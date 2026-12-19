import { useEffect, useState } from "react";
import { Clock, Radio } from "lucide-react";
import { api } from "../api.js";
import { createTvSocket } from "../socket.js";

const timeFormatter = new Intl.DateTimeFormat([], {
  hour: "numeric",
  minute: "2-digit"
});

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return timeFormatter.format(date);
}

function formatCountdown(item, now) {
  const start = new Date(item.scheduled_start);
  if (Number.isNaN(start.getTime())) return "";
  const minutes = Math.ceil((start.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return "Ready now";
  if (minutes === 1) return "1 minute";
  return `${minutes} minutes`;
}

function formatWindow(item) {
  const start = formatTime(item.scheduled_start);
  const end = formatTime(item.scheduled_end);
  return [start, end].filter(Boolean).join(" - ");
}

export default function TvDisplay() {
  const [tvData, setTvData] = useState(null);
  const [message, setMessage] = useState("Loading TV view...");
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    let active = true;
    api
      .getTv()
      .then((data) => {
        if (!active) return;
        setTvData(data);
        setMessage("");
      })
      .catch((error) => {
        if (active) setMessage(error.message || "TV view could not load.");
      });

    const socket = createTvSocket((data) => {
      setTvData(data);
      setMessage("");
    });
    socket.on("connect_error", () => {
      setMessage("Trying to reconnect to the Listening House server...");
    });
    return () => {
      active = false;
      socket.disconnect();
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const [page, setPage] = useState(0);
  const [layout, setLayout] = useState(tvLayout);
  const items = tvData?.upcoming || [];
  const size = layout.rows * layout.columns;
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = page % pages;
  const offset = current * size;

  useEffect(() => {
    const resize = () => setLayout(tvLayout());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  const rotating = pages > 1;
  useEffect(() => {
    if (!rotating) {
      setPage(0);
      return;
    }
    const timer = window.setInterval(() => {
      setPage((previous) => previous + 1);
      setNow(new Date());
    }, 10000);
    return () => window.clearInterval(timer);
  }, [rotating]);

  return (
    <section className="tv-page tv-board" aria-live="polite">
      <header className="tv-hero">
        <h1>Listening House</h1>
        <strong className="tv-pager">
          {items.length ? `Page ${current + 1} of ${pages}` : "Service times"}
        </strong>
        <div className="tv-clock">
          <Clock size={26} />
          <strong>{timeFormatter.format(now)}</strong>
        </div>
      </header>

      {message ? (
        <div className="tv-status">
          <Radio size={28} />
          <span>{message}</span>
        </div>
      ) : null}

      {!message && !items.length ? (
        <section className="tv-empty">
          <h2>No one is ready yet</h2>
          <p>
            Names will appear here about {tvData?.lead_minutes || 10} minutes before service time.
          </p>
        </section>
      ) : null}

      {!message && items.length > 0 && (
        <div
          className="tv-calls"
          style={{
            gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${layout.rows}, minmax(0, 1fr))`
          }}
        >
          {items.slice(offset, offset + size).map((item) => (
            <TvGuestCard
              key={`${item.daily_number}-${item.activity_name}-${item.scheduled_start}`}
              item={item}
              now={now}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function tvLayout() {
  return {
    columns: window.innerWidth >= 1060 ? 2 : 1,
    rows: Math.max(1, Math.min(6, Math.floor((window.innerHeight - 100) / 120)))
  };
}

function TvGuestCard({ item, now }) {
  return (
    <div className={`tv-guest-card is-${item.state}`}>
      <div className="tv-guest-number">{item.daily_number || "-"}</div>
      <div className="tv-guest-main">
        <strong>{item.guest_display_name}</strong>
        <span>{item.activity_name}</span>
      </div>
      <div className="tv-guest-time">
        <strong>{formatCountdown(item, now)}</strong>
        <span>{formatWindow(item)}</span>
      </div>
    </div>
  );
}
