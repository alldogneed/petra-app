export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireBusinessAuth, isGuardError } from "@/lib/auth-guards";
import { TENANT_PERMS, sessionHasTenantPermission } from "@/lib/permissions";
import { sendWithTemplateChain } from "@/lib/whatsapp-template-chain";
import { paymentRequestChain } from "@/lib/reminder-service";
import { allowedPaymentLinks, paymentRequestParams } from "@/lib/payment-request-template";
import { customerContactPhoneOf } from "@/lib/business-contact";
import { formatCurrency, toWhatsAppPhone } from "@/lib/utils";
import { rateLimit } from "@/lib/rate-limit";
import { manualSendFailureText, waitForDeliveryOutcome } from "@/lib/whatsapp-failure";

// POST /api/orders/[id]/payment-request
// Body: { message: string, link?: string }
// "דרישת תשלום" → "שלח מהמספר של פטרה" (נדב 4/12/2026): sends the order's payment link from
// Petra's number with the approved template petra_payment_request, so it reaches a customer who
// has not written in 24h. Amount, items, customer and links come from the DB — the client only
// supplies the edited free text (used only if the template is rejected: 24h window) and, when the
// order has no product link, the Stripe checkout link the dialog created (Stripe hosts only).
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireBusinessAuth(request);
  if (isGuardError(auth)) return auth;
  const { session, businessId } = auth;
  if (!sessionHasTenantPermission(session, businessId, TENANT_PERMS.MESSAGES_SEND)) {
    return NextResponse.json({ error: "אין לך הרשאה לשלוח הודעות ללקוחות" }, { status: 403 });
  }
  if (!sessionHasTenantPermission(session, businessId, TENANT_PERMS.PAYMENTS_WRITE)) {
    return NextResponse.json({ error: "אין לך הרשאה לשלוח בקשות תשלום" }, { status: 403 });
  }

  const rl = await rateLimit(`wa-send:${businessId}`, businessId, { max: 20, windowMs: 10 * 60 * 1000 });
  if (!rl.allowed) {
    return NextResponse.json({ error: "יותר מדי הודעות. נסה שוב בעוד מספר דקות." }, { status: 429 });
  }

  try {
    const body = (await request.json().catch(() => null)) as { message?: unknown; link?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (message.length > 1500) return NextResponse.json({ error: "ההודעה ארוכה מדי (מקסימום 1500 תווים)" }, { status: 400 });

    const order = await prisma.order.findFirst({
      where: { id: params.id, businessId },
      select: {
        id: true,
        status: true,
        total: true,
        customer: { select: { id: true, name: true, phone: true } },
        lines: { select: { name: true, priceListItem: { select: { paymentUrl: true } } } },
        payments: { select: { amount: true, status: true } },
        business: { select: { phone: true, customerContactPhone: true } },
      },
    });
    if (!order) return NextResponse.json({ error: "ההזמנה לא נמצאה" }, { status: 404 });
    if (order.status === "cancelled") {
      return NextResponse.json({ error: "ההזמנה בוטלה" }, { status: 409 });
    }
    if (!order.customer?.phone?.trim()) return NextResponse.json({ error: "ללקוח אין מספר טלפון" }, { status: 400 });

    const paid = order.payments.filter((p) => p.status === "paid").reduce((s, p) => s + (p.amount ?? 0), 0);
    const due = Math.round(((order.total ?? 0) - paid) * 100) / 100;
    if (due <= 0) return NextResponse.json({ error: "ההזמנה כבר שולמה במלואה" }, { status: 409 });

    const links = allowedPaymentLinks(order.lines.map((l) => l.priceListItem?.paymentUrl), body?.link);
    if (links.length === 0) {
      return NextResponse.json({ error: "אין קישור תשלום להזמנה (מחירון ← קישור לתשלום)" }, { status: 400 });
    }

    const to = toWhatsAppPhone(order.customer.phone);
    if (!to) return NextResponse.json({ error: "מספר הטלפון של הלקוח לא תקין" }, { status: 400 });

    const steps = paymentRequestChain(
      paymentRequestParams({
        customerName: order.customer.name,
        lines: order.lines,
        totalLabel: formatCurrency(due),
        links,
        phone: customerContactPhoneOf(order.business),
      })
    );
    const result = await sendWithTemplateChain({
      to,
      steps,
      // Free text only if the template is rejected — delivered inside the 24h window only.
      fallbackBody: message || `דרישת תשלום על סך ${formatCurrency(due)}. לתשלום מאובטח: ${links.join(" ")}`,
      businessId,
      context: "payment_request",
    });
    if (!result.success) {
      return NextResponse.json({ error: result.error || "השליחה נכשלה" }, { status: 502 });
    }

    const wamid = result.messageSid ?? "";
    const outcome = wamid.startsWith("wamid.")
      ? await waitForDeliveryOutcome(() =>
          prisma.whatsAppMessageLog.findFirst({ where: { wamid }, select: { status: true, errorCode: true, errorMessage: true } })
        )
      : ({ state: "unknown" } as const);

    const what = `דרישת תשלום על סך ${formatCurrency(due)}`;
    if (outcome.state === "failed") {
      await prisma.timelineEvent
        .create({ data: { customerId: order.customer.id, businessId, type: "whatsapp_failed", description: `${what} לא נמסרה בוואטסאפ (נדחתה ע"י וואטסאפ)` } })
        .catch((err) => console.error("[payment-request] timeline write failed:", err));
      return NextResponse.json({ error: manualSendFailureText(outcome.errorCode), failed: true, errorCode: outcome.errorCode }, { status: 422 });
    }

    await prisma.timelineEvent
      .create({ data: { customerId: order.customer.id, businessId, type: "whatsapp_sent", description: `${what} נשלחה בוואטסאפ מהמספר של פטרה` } })
      .catch((err) => console.error("[payment-request] timeline write failed:", err));

    return NextResponse.json({
      success: true,
      via: result.via,
      amount: due,
      delivery: outcome.state === "accepted" ? outcome.status : "unknown",
    });
  } catch (error) {
    console.error("Order payment request send error:", error);
    return NextResponse.json({ error: "שגיאה בשליחת דרישת התשלום" }, { status: 500 });
  }
}
