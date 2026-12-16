import { google } from "googleapis";
import type { FlightRecord } from "./api/flights/route";
import RouteView from "@/components/RouteView";

export const revalidate = 3600;

// The whole page is prerendered with this data embedded (HTML + RSC payload), and
// Vercel fails ISR pages over 20 MB. The sheet grows every run, so ship full rows
// only for the latest scrape (table / cards / modal) and, for older scrapes, one
// compact row per day+departure+airline (all the history chart needs).
function slimHistory(all: FlightRecord[]): FlightRecord[] {
  if (!all.length) return all;
  const latest = all.reduce((a, b) => (a.scrape_date > b.scrape_date ? a : b)).scrape_date;
  const out: FlightRecord[] = [];
  const history = new Map<string, FlightRecord>();
  for (const r of all) {
    if (r.scrape_date === latest) { out.push(r); continue; }
    const key = `${r.scrape_date.slice(0, 10)}|${r.departure_date}|${r.airline}`;
    const prev = history.get(key);
    if (!prev || r.scrape_date > prev.scrape_date) {
      history.set(key, {
        scrape_date: r.scrape_date, departure_date: r.departure_date, return_date: "",
        airline: r.airline, price_thb: r.price_thb, dep_time: "", arr_time: "", duration: "", gf_link: "",
      });
    }
  }
  return Array.from(history.values()).concat(out);
}

async function fetchSheet(range: string): Promise<FlightRecord[]> {
  try {
    const credsJson = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON!);
    const auth = new google.auth.GoogleAuth({
      credentials: credsJson,
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    const sheets = google.sheets({ version: "v4", auth });
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID!,
      range,
    });
    const rows = res.data.values ?? [];
    if (rows.length < 2) return [];
    const headers = rows[0] as string[];
    return slimHistory(rows.slice(1).map((row) => {
      const obj: Record<string, string> = {};
      headers.forEach((h, i) => (obj[h] = row[i] ?? ""));
      return {
        scrape_date:    obj.scrape_date,
        departure_date: obj.departure_date,
        return_date:    obj.return_date,
        airline:        obj.airline,
        price_thb:      Number(obj.price_thb) || 0,
        dep_time:       obj.dep_time,
        arr_time:       obj.arr_time,
        duration:       obj.duration,
        gf_link:        obj.gf_link,
      };
    }));
  } catch (err) {
    console.error(`fetchSheet(${range}) failed:`, err instanceof Error ? err.message : err);
    return [];
  }
}

export default async function HomePage() {
  const [nrtData, kixData, hrbData, aatData, canData] = await Promise.all([
    fetchSheet("FlightPrices!A:I"),
    fetchSheet("BKKKIXPrices!A:I"),
    fetchSheet("BKKHRBPrices!A:I"),
    fetchSheet("BKKAATPrices!A:I"),
    fetchSheet("BKKCANPrices!A:I"),
  ]);

  return (
    <main>
      <RouteView
        nrtData={nrtData}
        kixData={kixData}
        hrbData={hrbData}
        aatData={aatData}
        canData={canData}
      />
    </main>
  );
}
