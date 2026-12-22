import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { DEFAULT_TIMEOUT_MS } from "./api/client.js";
import { dealershipsQuery, loadFailure } from "./api/queries.js";
import { DayBoard } from "./board/DayBoard.js";
import { BookingForm, type FormSelection } from "./booking/BookingForm.js";
import { DebugPane } from "./debug/DebugPane.js";
import { StaffPicker } from "./staff/StaffPicker.js";
import { useSelectedStaffId } from "./staff/staff-store.js";
import { todayIn } from "./time/local-values.js";

interface BoardView {
  dealershipId: string | null;
  date: string | null;
}

const FOLLOW_FORM: BoardView = { dealershipId: null, date: null };

interface DealershipToday {
  dealershipId: string;
  date: string;
}

export interface AppProps {
  bookingTimeoutMs?: number;
}

export function App({ bookingTimeoutMs = DEFAULT_TIMEOUT_MS }: AppProps) {
  const staffId = useSelectedStaffId();
  const dealerships = useQuery({ ...dealershipsQuery(staffId), placeholderData: keepPreviousData });
  const [formDealershipId, setFormDealershipId] = useState<string | null>(null);
  const [formDate, setFormDate] = useState<string | null>(null);
  const [boardView, setBoardView] = useState<BoardView>(FOLLOW_FORM);
  const [formSelection, setFormSelection] = useState<FormSelection | null>(null);
  const [bookingInFlight, setBookingInFlight] = useState(false);
  const [today, setToday] = useState<DealershipToday | null>(null);
  const boardHeadingRef = useRef<HTMLHeadingElement>(null);

  const list = dealerships.data ?? [];
  const dealership = list.find((entry) => entry.id === formDealershipId) ?? list.at(0) ?? null;
  if (dealership !== null && today?.dealershipId !== dealership.id) {
    setToday({ dealershipId: dealership.id, date: todayIn(dealership.timeZone, Date.now()) });
  }
  const dealershipToday =
    dealership !== null && today?.dealershipId === dealership.id ? today.date : "";
  const date = formDate ?? dealershipToday;
  const boardDealership = list.find((entry) => entry.id === boardView.dealershipId) ?? dealership;
  const boardDate = boardView.date ?? date;

  const raceTarget =
    dealership === null || formSelection === null ? null : { dealership, date, ...formSelection };

  let unavailable: string | null = null;
  if (dealerships.isPending) unavailable = "Loading dealerships…";
  else if (dealerships.isError) {
    unavailable = `Could not load dealerships. ${loadFailure(dealerships.error)}`;
  } else if (dealership === null) unavailable = "This staff member has no dealerships.";

  return (
    <div className="app">
      <header className="app-header">
        <h1>Booking scheduler</h1>
        <StaffPicker disabled={bookingInFlight} />
      </header>
      <main className="app-panels">
        <section className="panel" aria-labelledby="booking-heading">
          <h2 id="booking-heading">New booking</h2>
          {dealership === null ? (
            <p className="hint">{unavailable}</p>
          ) : (
            <BookingForm
              dealerships={list}
              dealership={dealership}
              date={date}
              onDealershipChange={(dealershipId) => {
                setFormDealershipId(dealershipId);
                setBoardView(FOLLOW_FORM);
              }}
              onDateChange={(nextDate) => {
                setFormDate(nextDate);
                setBoardView(FOLLOW_FORM);
              }}
              onSelectionChange={setFormSelection}
              onSendingChange={setBookingInFlight}
              timeoutMs={bookingTimeoutMs}
            />
          )}
        </section>
        <section className="panel" aria-labelledby="board-heading">
          <h2 id="board-heading" ref={boardHeadingRef} tabIndex={-1}>
            Day board
          </h2>
          {boardDealership === null ? (
            <p className="hint">{unavailable}</p>
          ) : (
            <DayBoard
              dealerships={list}
              dealership={boardDealership}
              date={boardDate}
              onDealershipChange={(dealershipId) => {
                setBoardView((current) => ({ ...current, dealershipId }));
              }}
              onDateChange={(nextDate) => {
                setBoardView((current) => ({ ...current, date: nextDate }));
              }}
              onCancelFinished={() => {
                boardHeadingRef.current?.focus();
              }}
            />
          )}
        </section>
        <section className="panel debug-panel" aria-labelledby="debug-heading">
          <h2 id="debug-heading">Debug</h2>
          <DebugPane raceTarget={raceTarget} />
        </section>
      </main>
    </div>
  );
}
