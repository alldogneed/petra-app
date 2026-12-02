import { archiveAdultYear, ADULT_HISTORY_KEEP, type VaccinePlan } from "@/lib/vaccine-plan";

describe("archiveAdultYear (סימבה 2/12/2026)", () => {
  const plan: VaccinePlan = {
    adults: { year: 2026, RABIES_BOOSTER: [{ planned: "2026-04", done: "2026-04-10" }] },
    puppies: { RABIES_PRIMARY: [{ planned: "2025-01-01", done: "2025-01-01" }] },
  };

  it("moves the year to the archive and opens the next one", () => {
    const out = archiveAdultYear(plan, 2026)!;
    expect(out.adults?.year).toBe(2027);
    expect(out.adults?.RABIES_BOOSTER?.every((e) => e.done === null)).toBe(true);
    expect(out.adultsHistory?.map((h) => h.year)).toEqual([2026]);
    expect(out.adultsHistory?.[0].RABIES_BOOSTER?.[0].done).toBe("2026-04-10");
    expect(out.puppies).toEqual(plan.puppies);
  });

  it("a second click (year already moved) does nothing", () => {
    const once = archiveAdultYear(plan, 2026)!;
    expect(archiveAdultYear(once, 2026)).toBeNull();
    expect(archiveAdultYear({}, 2026)).toBeNull();
  });

  it("keeps at most ADULT_HISTORY_KEEP years, oldest dropped", () => {
    let p: VaccinePlan = { adults: { year: 2010 } };
    for (let y = 2010; y < 2010 + ADULT_HISTORY_KEEP + 3; y++) p = archiveAdultYear(p, y)!;
    expect(p.adultsHistory).toHaveLength(ADULT_HISTORY_KEEP);
    expect(p.adultsHistory?.[0].year).toBe(2013);
  });
});
