import { InspectorList } from "./InspectorList.js";
import { RaceButton, type RaceTarget } from "./RaceButton.js";

export interface DebugPaneProps {
  raceTarget: RaceTarget | null;
}

export function DebugPane({ raceTarget }: DebugPaneProps) {
  return (
    <div className="debug-pane">
      <RaceButton target={raceTarget} />
      <InspectorList />
    </div>
  );
}
