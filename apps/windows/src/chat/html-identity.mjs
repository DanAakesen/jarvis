// Who is who for a model-written document. A title or an artifact ID alone never says so, because Jarvis reuses one artifact ID for every revision of the same
// document; the delivery identity (`../../shared/html-delivery.mjs`) is what ties a live view to its archived answer.
export {exactVersion} from "../../shared/html-delivery.mjs";

/** Remembers the last `limit` command IDs, so a command the server delivers twice is acknowledged but not applied twice. */
export function createSeen(limit=256){
  const ids=new Set();
  return {
    has:id=>ids.has(id),
    add(id){ids.delete(id);ids.add(id);if(ids.size>limit)ids.delete(ids.values().next().value);},
  };
}
