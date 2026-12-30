import { expect, it } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import { discardRejectedChatInput } from "../chat.service";
it("asks the database to remove only the raced request's own input", async () => {
  const fake = scriptedDb([{ rpc: "discard_rejected_chat_input", data: true }]);
  expect(await discardRejectedChatInput(fake.db, { chatId: "chat", inputMessageId: "rejected", userId: "actor" })).toEqual({ ok: true });
  expect(fake.calls[0].args).toEqual({ p_chat_id: "chat", p_message_id: "rejected", p_user_id: "actor" });
  fake.done();
});
