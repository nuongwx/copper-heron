import { StaffPicker } from "./staff/StaffPicker.js";

export function App() {
  return (
    <div className="app">
      <header className="app-header">
        <h1>Booking scheduler</h1>
        <StaffPicker />
      </header>
      <main className="app-panels">
        <section className="panel" aria-labelledby="booking-heading">
          <h2 id="booking-heading">New booking</h2>
        </section>
        <section className="panel" aria-labelledby="board-heading">
          <h2 id="board-heading">Day board</h2>
        </section>
        <section className="panel" aria-labelledby="debug-heading">
          <h2 id="debug-heading">Debug</h2>
        </section>
      </main>
    </div>
  );
}
