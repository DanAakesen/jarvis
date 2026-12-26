/** Call-local evidence for unbound speech. The request constrains quotation, never reply ownership. */
export interface LiveBookingState {
  readonly requestId: string;
  readonly status: 'pending' | 'incomplete' | 'confirmed';
}

export function createLiveBookingSpeech() {
  const pending = new Set<LiveBookingState>();
  let latest: LiveBookingState | undefined;
  const record = (requestId: string, status: 'incomplete' | 'confirmed') => {
    // Order by the stored owner turn, never by which provider or audit returned last.
    if (!latest || BigInt(requestId) >= BigInt(latest.requestId)) latest = { requestId, status };
  };
  return {
    dispatch(requestId: string) {
      const batch = { requestId, status: 'pending' } as const;
      pending.add(batch);
      return (confirmed: boolean) => {
        if (pending.delete(batch)) record(requestId, confirmed ? 'confirmed' : 'incomplete');
      };
    },
    incomplete(requestId: string) { record(requestId, 'incomplete'); },
    snapshot(): LiveBookingState | undefined {
      let state = latest;
      for (const batch of pending) {
        if (!state || BigInt(batch.requestId) > BigInt(state.requestId)) state = batch;
        else if (state.status !== 'incomplete' || state.requestId !== batch.requestId) {
          // Overlapping work cannot borrow a receipt from either request.
          state = { requestId: state.requestId, status: 'pending' };
        }
      }
      return state;
    },
  };
}

/** A message can span dispatch or settlement. Keep pending words out of automatic quotations. */
export function liveSpeechSource(parts: readonly { readonly booking?: LiveBookingState }[]): string {
  const states = parts.flatMap(part => part.booking ? [part.booking] : []);
  const last = states.at(-1);
  if (!last) return 'live-speech:';
  const uncertain = states.find(state => state.status !== 'confirmed');
  if (!uncertain) return 'live-speech:ordinary:';
  if (states.some(state => state.status === 'pending' || state.requestId !== last.requestId)) {
    return `live-speech:unverified:${last.requestId}:pending:`;
  }
  return `live-speech:unverified:${uncertain.requestId}:`;
}
