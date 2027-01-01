// What the backend answered when the shell asked it where one of the
// person's documents, folders or projects is.
//
// The shell deletes nothing itself, but the page deletes a document's record
// once the shell says its file is dealt with. So an answer counts only when
// it was read whole and says what was asked: an answer that arrived as 200
// and could not be read, or that does not carry the place asked for, is not
// "there is no file here". Taking it as that would leave the file in the
// folder with its record gone.

// The answer to a request: `ok` only for a success whose body is an object.
// A refusal keeps whatever body it had, which may say why.
async function readAnswer(response, { log = console.error } = {}) {
  let body = null;
  try {
    body = await response.json();
  } catch (err) {
    if (response.ok) log("[mike-desktop] could not read the backend's answer about a file", err);
  }
  const whole = body !== null && typeof body === "object" && !Array.isArray(body);
  return { ok: response.ok && whole, status: response.status, body: whole ? body : null };
}

// The place an answer names under `key`: `known` when the answer says where
// it is, or says in so many words (null) that there is none.
function placeIn(answer, key) {
  if (!answer?.ok || !Object.hasOwn(answer.body, key)) return { known: false, at: null };
  const at = answer.body[key];
  if (at === null) return { known: true, at: null };
  return typeof at === "string" && at ? { known: true, at } : { known: false, at: null };
}

module.exports = { readAnswer, placeIn };
