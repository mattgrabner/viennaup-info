import snapshot from "@/data/archive/december-2026-snapshot.json";

const archivedEvents = snapshot.filter((event) => event.date?.startsWith("2026-"));
import styles from "./page.module.css";

export const metadata = {
  title: "ViennaUP 2026 Archive",
  description: "Historical 2026 ViennaUP map listings, separate from the current programme."
};

export default function ArchivePage() {
  const formatDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return (
    <main className={styles.page}>
      <nav><a href="/">← ViennaUP 2027 map</a></nav>
      <h1>ViennaUP 2026 Archive</h1>
      <p>Past listings for reference only. They are not confirmed for 2027 and cannot be booked here.</p>
      <p><a href="https://viennaup.com/this-was-viennaup-2026/">Organizer’s 2026 recap</a></p>
      <ul className={styles.events}>
        {archivedEvents.map((event) => (
          <li key={event.uid}>
            <strong>{event.title}</strong>
            <span>{formatDate.format(new Date(event.date))} · {event.location}</span>
          </li>
        ))}
      </ul>
    </main>
  );
}
