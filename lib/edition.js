export const edition = {
  year: 2027,
  warmupStart: "2027-05-07",
  warmupEnd: "2027-05-09",
  festivalStart: "2027-05-10",
  festivalEnd: "2027-05-14",
  announcedProgrammeMonth: "February 2027",
  firstPossibleProgrammeDate: "2027-02-01",
  officialUrl: "https://viennaup.com/",
  officialProgrammeUrl: "https://viennaup.com/programme/",
  archivePath: "/archive/2026"
};

export function isCurrentEvent(event) {
  return typeof event?.date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(event.date) &&
    event.date >= edition.warmupStart && event.date <= edition.festivalEnd &&
    !event.hidden && !event.cancelled;
}

export function programmeStatus(events) {
  return {
    year: edition.year,
    warmup: { start: edition.warmupStart, end: edition.warmupEnd },
    festival: { start: edition.festivalStart, end: edition.festivalEnd },
    officialProgramme: edition.officialProgrammeUrl,
    fullProgrammeExpected: edition.announcedProgrammeMonth,
    status: events.some((event) => event.listingStatus === "preliminary") ? "preliminary" :
      events.length ? "listings_available" : "awaiting_programme",
    note: events.some((event) => event.listingStatus === "preliminary") ?
      "Early entries from the organizer’s feed are provisional and have no published ticket links. The full programme is expected in February." :
      events.length ? "Only current-edition listings. Do not assume ticket availability." :
      "Only festival dates are confirmed on this map. Do not infer individual events, times or tickets from previous editions."
  };
}
