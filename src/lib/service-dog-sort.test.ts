import { compareByBirthDate, compareByCertificationMonth } from "./service-dog-sort";

const dog = (name: string, certificationDate: string | null, birthDate: string | null = null) => ({
  certificationDate,
  pet: { name, birthDate },
});

describe("compareByCertificationMonth", () => {
  it("orders by month across years, then year, then day", () => {
    const dogs = [
      dog("ד", "2026-02-10T00:00:00.000Z"),
      dog("ג", "2026-01-03T00:00:00.000Z"),
      dog("ב", "2025-01-20T00:00:00.000Z"),
      dog("א", "2027-01-01T00:00:00.000Z"),
      dog("ה", "2025-12-31T00:00:00.000Z"),
      dog("ו", "2025-02-05T00:00:00.000Z"),
    ];
    expect([...dogs].sort(compareByCertificationMonth).map((d) => d.pet.name)).toEqual(["ב", "ג", "א", "ו", "ד", "ה"]);
  });

  it("reads the stored UTC day, so the 1st of a month stays in that month", () => {
    const a = dog("x", "2026-03-01T00:00:00.000Z");
    const b = dog("y", "2026-02-28T00:00:00.000Z");
    expect(compareByCertificationMonth(a, b)).toBeGreaterThan(0);
  });

  it("puts dogs without a certification date last, by name", () => {
    const dogs = [dog("ב", null), dog("ג", "2026-05-01T00:00:00.000Z"), dog("א", null)];
    expect([...dogs].sort(compareByCertificationMonth).map((d) => d.pet.name)).toEqual(["ג", "א", "ב"]);
  });

  it("breaks a same-day tie by name", () => {
    const dogs = [dog("ש", "2026-04-04T00:00:00.000Z"), dog("ב", "2026-04-04T00:00:00.000Z")];
    expect([...dogs].sort(compareByCertificationMonth).map((d) => d.pet.name)).toEqual(["ב", "ש"]);
  });
});

describe("compareByBirthDate", () => {
  it("keeps the old order: oldest first, no birth date last", () => {
    const dogs = [dog("a", null, null), dog("b", null, "2024-05-01"), dog("c", null, "2022-01-01")];
    expect([...dogs].sort(compareByBirthDate).map((d) => d.pet.name)).toEqual(["c", "b", "a"]);
  });
});
