export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBusinessAuth, isGuardError } from "@/lib/auth-guards";
import { sessionHasTenantPermission, TENANT_PERMS } from "@/lib/permissions";
import { logActivity, ACTIVITY_ACTIONS } from "@/lib/activity-log";
import { ENTITY_TYPES } from "@/lib/activity-actions";
import { cancelBoardingCheckoutReminders, rescheduleBoardingCheckoutReminder, scheduleBoardingThankYou } from "@/lib/reminder-service";
import { syncBoardingToGcal, deleteBoardingFromGcal } from "@/lib/google-calendar";
import { getBoardingStay, updateBoardingStay, deleteBoardingStay, ServiceError } from "@/services/boarding";
import { countLinkedStayOrders, syncStayOrderToDates, type StayOrderSyncResult } from "@/services/stay-billing";

const PatchBoardingSchema = z.object({
  checkIn: z.string().datetime().optional(),
  actualCheckinTime: z.string().datetime().optional(),
  checkOut: z.string().datetime().nullable().optional(),
  actualCheckoutTime: z.string().datetime().optional(),
  status: z.enum(["reserved", "checked_in", "checked_out", "canceled"]).optional(),
  isTentative: z.boolean().optional(),
  roomId: z.string().min(1).nullable().optional(),
  yardId: z.string().min(1).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  checkinNotes: z.string().max(500).optional(),
  checkoutNotes: z.string().max(500).optional(),
  feedingPlan: z.string().max(2000).nullable().optional(),
  medicalNeeds: z.string().max(2000).nullable().optional(),
  dailyTrainingMinutes: z.number().int().min(0).max(480).nullable().optional(),
  /** Dates changed → also update the linked payment order (dates + nights). Needs PAYMENTS_WRITE. */
  syncOrder: z.boolean().optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const authResult = await requireBusinessAuth(request);
    if (isGuardError(authResult)) return authResult;

    try {
      const stay = await getBoardingStay(authResult.businessId, prisma, params.id);
      return NextResponse.json(stay);
    } catch (e) {
      if (e instanceof ServiceError && e.code === "NOT_FOUND") return NextResponse.json({ error: "שהייה לא נמצאה" }, { status: 404 });
      throw e;
    }
  } catch (error) {
    console.error("GET boarding stay error:", error);
    return NextResponse.json({ error: "שגיאה בטעינת שהייה" }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const authResult = await requireBusinessAuth(request);
    if (isGuardError(authResult)) return authResult;

    const raw = await request.json();
    const parsed = PatchBoardingSchema.safeParse(raw);
    if (!parsed.success) return NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 });
    const body = parsed.data;

    // Moving a stay (room / yard / dates) = boarding management (rule #34): owner-controllable
    // via BOARDING_MANAGE (on by default for every role). Status, notes and actual check-in /
    // check-out times stay open to every member.
    const movesStay = body.roomId !== undefined || body.yardId !== undefined || body.checkIn !== undefined || body.checkOut !== undefined;
    if (movesStay && !sessionHasTenantPermission(authResult.session, authResult.businessId, TENANT_PERMS.BOARDING_MANAGE)) {
      return NextResponse.json({ error: "אין הרשאה לשנות חדר או תאריכים של שהייה" }, { status: 403 });
    }

    const { syncOrder, ...stayInput } = body;
    const changesDates = body.checkIn !== undefined || body.checkOut !== undefined;
    const before = changesDates
      ? await prisma.boardingStay.findFirst({ where: { id: params.id, businessId: authResult.businessId }, select: { checkIn: true, checkOut: true } })
      : null;

    let stay;
    try {
      stay = await updateBoardingStay(authResult.businessId, prisma, params.id, stayInput);
    } catch (e) {
      if (e instanceof ServiceError) {
        const status = e.code === "NOT_FOUND" ? 404 : e.code === "CONFLICT" ? 409 : 400;
        return NextResponse.json({ error: e.message }, { status });
      }
      throw e;
    }

    // Reminder side effects
    if (body.status === "canceled") {
      // A canceled stay must not get its checkout WhatsApp.
      await cancelBoardingCheckoutReminders(params.id).catch(console.error);
    } else if (body.status === "checked_out") {
      await cancelBoardingCheckoutReminders(params.id).catch(console.error);
      if (stay.customerId) {
        await scheduleBoardingThankYou({
          id: stay.id,
          businessId: stay.businessId,
          customerId: stay.customerId,
          checkOut: stay.checkOut,
          pet: { name: stay.pet.name },
          customer: { name: stay.customer?.name ?? stay.pet.name },
        }).catch(console.error);
      }
    } else if (body.checkOut !== undefined && stay.customerId) {
      await rescheduleBoardingCheckoutReminder({
        id: stay.id,
        businessId: stay.businessId,
        customerId: stay.customerId,
        checkOut: stay.checkOut,
        pet: { name: stay.pet.name },
        customer: { name: stay.customer?.name ?? stay.pet.name },
      }).catch(console.error);
    }

    const { session } = authResult;
    const action =
      body.status === "checked_in" ? ACTIVITY_ACTIONS.CHECKIN_BOARDING :
      body.status === "checked_out" ? ACTIVITY_ACTIONS.CHECKOUT_BOARDING :
      undefined;
    if (action) {
      logActivity(session.user.id, session.user.name, action, {
        businessId: authResult.businessId,
        entityType: ENTITY_TYPES.BOARDING,
        entityId: params.id,
        entityLabel: stay.pet?.name ?? null,
      });
    }

    if (body.status === "canceled") {
      await deleteBoardingFromGcal(params.id, authResult.businessId).catch((err) =>
        console.error("Failed to delete boarding from GCal:", err)
      );
    } else {
      await syncBoardingToGcal(params.id, authResult.businessId).catch((err) =>
        console.error("Failed to sync boarding to GCal:", err)
      );
    }

    // Linked payment order follows the new dates (גבעת הכלבים 29/11/2026). Only when asked and allowed;
    // otherwise the caller is told the order was left as it was.
    let orderSync: StayOrderSyncResult | undefined;
    // Minute precision: the edit dialog resends unchanged dates without seconds.
    const minute = (d: Date | null | undefined) => (d ? Math.floor(d.getTime() / 60_000) : null);
    const datesMoved = before && (minute(before.checkIn) !== minute(stay.checkIn) || minute(before.checkOut) !== minute(stay.checkOut));
    if (before && datesMoved) {
      const canSync = !!syncOrder && sessionHasTenantPermission(authResult.session, authResult.businessId, TENANT_PERMS.PAYMENTS_WRITE);
      if (canSync) {
        orderSync = await syncStayOrderToDates(authResult.businessId, stay.id, before, { checkIn: stay.checkIn, checkOut: stay.checkOut });
      } else if ((await countLinkedStayOrders(authResult.businessId, stay.id)) > 0) {
        orderSync = { status: "skipped", orders: [] };
      }
    }

    return NextResponse.json(orderSync ? { ...stay, orderSync } : stay);
  } catch (error) {
    console.error("PATCH boarding stay error:", error);
    return NextResponse.json({ error: "שגיאה בעדכון שהייה" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const authResult = await requireBusinessAuth(request);
    if (isGuardError(authResult)) return authResult;

    await cancelBoardingCheckoutReminders(params.id);

    // Read the pet name before the row disappears (scoped to this business).
    const toDelete = await prisma.boardingStay.findFirst({
      where: { id: params.id, businessId: authResult.businessId },
      select: { pet: { select: { name: true } } },
    });

    try {
      await deleteBoardingStay(authResult.businessId, prisma, params.id);
    } catch (e) {
      if (e instanceof ServiceError && e.code === "NOT_FOUND") return NextResponse.json({ error: "שהייה לא נמצאה" }, { status: 404 });
      throw e;
    }

    const { session } = authResult;
    await logActivity(session.user.id, session.user.name, ACTIVITY_ACTIONS.DELETE_BOARDING, {
      businessId: authResult.businessId,
      entityType: ENTITY_TYPES.BOARDING,
      entityId: params.id,
      entityLabel: toDelete?.pet?.name ?? null,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DELETE boarding stay error:", error);
    return NextResponse.json({ error: "שגיאה במחיקת שהייה" }, { status: 500 });
  }
}
