export const initialState = {
  displayMode: "orb",
  mode: "rest",
  section: "chat",
  more: false,
};
export function createInitialState(displayMode) {
  return transition(initialState, { type: "set-display-mode", displayMode });
}
const restingMode = (state) =>
  state.displayMode === "mini" ? "hover" : "rest";
export function transition(state, event) {
  switch (event.type) {
    case "set-display-mode":
      return ["orb", "mini"].includes(event.displayMode)
        ? {
            ...state,
            displayMode: event.displayMode,
            mode: event.displayMode === "mini" ? "hover" : "rest",
            more: false,
          }
        : state;
    case "orb-toggle":
      return (event.open ?? state.mode !== "open")
        ? {
            ...state,
            mode: "open",
            section: "chat",
            more: false,
          }
        : {
            ...state,
            mode: restingMode(state),
            more: false,
          };
    case "select":
      return {
        ...state,
        mode:
          state.mode === "open" && state.section === event.section
            ? "hover"
            : "open",
        section: event.section,
        more: false,
      };
    case "more":
      return {
        ...state,
        mode: state.mode === "rest" ? "hover" : state.mode,
        more: !state.more,
      };
    case "escape":
      return state.more
        ? { ...state, more: false }
        : state.mode === "open"
          ? { ...state, mode: "hover" }
          : {
              ...state,
              mode: restingMode(state),
              more: false,
            };
    case "collapse":
      return {
        ...state,
        mode: restingMode(state),
        more: false,
      };
    default:
      return state;
  }
}
