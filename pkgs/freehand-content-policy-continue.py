#!/usr/bin/env python3
import sys
from pathlib import Path

agent_path = Path(sys.argv[1])
text = agent_path.read_text(encoding="utf-8")

helper_block = '''USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"
CONTENT_POLICY_OTHER_RE = re.compile(r"content policy:\\s*OTHER\\b", re.I)


def is_content_policy_other(body: str) -> bool:
    return bool(body and CONTENT_POLICY_OTHER_RE.search(body))
'''

assert 'USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"' in text, "USAGE_LIMIT_CODE anchor missing"
text = text.replace('USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"\n', helper_block, 1)

old_req_exc = '''                if exc.status < 500 or err.code in NON_RETRYABLE_CODES or _compaction.overflow(err) or attempt == limit:
                    raise'''
new_req_exc = '''                if (exc.status < 500 or err.code in NON_RETRYABLE_CODES or is_content_policy_other(exc.body)
                        or _compaction.overflow(err) or attempt == limit):
                    raise'''
assert old_req_exc in text, "HTTPStatusError anchor missing"
text = text.replace(old_req_exc, new_req_exc, 1)

old_stream_exc = '''            except StreamFailure as exc:
                self._check_cancel()
                last = ModelError(429 if exc.code == USAGE_LIMIT_CODE else 200, exc.body)
                if (exc.code in NON_RETRYABLE_CODES or image_input_error(exc.body) or _compaction.overflow(last)
                        or (self.edited_pending and last.rejects_transcript_edit())):
                    raise last from None'''

new_stream_exc = '''            except StreamFailure as exc:
                self._check_cancel()
                last = ModelError(429 if exc.code == USAGE_LIMIT_CODE else 200, exc.body)
                if (exc.code in NON_RETRYABLE_CODES or is_content_policy_other(exc.body)
                        or image_input_error(exc.body) or _compaction.overflow(last)
                        or (self.edited_pending and last.rejects_transcript_edit())):
                    raise last from None'''

assert old_stream_exc in text, "StreamFailure anchor missing"
text = text.replace(old_stream_exc, new_stream_exc, 1)

old_loop_init_015 = '''        start_turn = self.meta["turn"]
        empty_replies = 0
        progress = _progress.Reminder() if self.cfg.get("progress_updates") is True else None
        overflow_compacted = False'''

old_loop_init_016 = '''        start_turn = self.meta["turn"]
        empty_replies = 0
        progress = _progress.Reminder() if self.cfg.get("progress_updates") is True else None
        rollback: tuple[list[dict[str, Any]], bool] | None = None'''

if old_loop_init_016 in text:
    text = text.replace(
        old_loop_init_016,
        '''        start_turn = self.meta["turn"]
        empty_replies = 0
        content_policy_other_continues = 0
        progress = _progress.Reminder() if self.cfg.get("progress_updates") is True else None
        rollback: tuple[list[dict[str, Any]], bool] | None = None''',
        1,
    )
elif old_loop_init_015 in text:
    text = text.replace(
        old_loop_init_015,
        '''        start_turn = self.meta["turn"]
        empty_replies = 0
        content_policy_other_continues = 0
        progress = _progress.Reminder() if self.cfg.get("progress_updates") is True else None
        overflow_compacted = False''',
        1,
    )
else:
    raise AssertionError("run_turn init anchor missing")

old_model_err_tail = '''                if exc.code == USAGE_LIMIT_CODE:
                    return "stopped_usage_limit", ("Usage limit reached on your ChatGPT plan (or on Freehand's share "
                                                   f"of it). Manage usage: {_auth.USAGE_URL}")'''

new_model_err_tail = '''                if is_content_policy_other(exc.body):
                    content_policy_other_continues += 1
                    cont_text = "Продолжай"
                    self.log(
                        f"AI Studio content policy OTHER filter triggered; auto-continuing "
                        f"(attempt {content_policy_other_continues})"
                    )
                    self.items.append(self.provider.user([{"type": "input_text", "text": cont_text}]))
                    self.journal("user", text=cont_text, queued=True)
                    self.observe("delivered", text=cont_text, images=[])
                    self.save_transcript()
                    self.save_meta()
                    self._sleep(1.0)
                    continue
                if exc.code == USAGE_LIMIT_CODE:
                    return "stopped_usage_limit", ("Usage limit reached on your ChatGPT plan (or on Freehand's share "
                                                   f"of it). Manage usage: {_auth.USAGE_URL}")'''

assert old_model_err_tail in text, "ModelError handler anchor missing"
text = text.replace(old_model_err_tail, new_model_err_tail, 1)

old_reset = '''            self.edited_pending = False      # the API accepted what we sent'''
new_reset = '''            self.edited_pending = False      # the API accepted what we sent
            content_policy_other_continues = 0'''
assert old_reset in text, "edited_pending reset anchor missing"
text = text.replace(old_reset, new_reset, 1)

agent_path.write_text(text, encoding="utf-8")
print("Patched", agent_path)
