// Allocate before each read so a slow history response cannot override a newer chat update.
export let observation = 0;

export function nextBrowserObservation() {
  return ++observation;
}
