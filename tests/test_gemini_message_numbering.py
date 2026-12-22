import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOOK = ROOT / "pkgs" / "gemini-app2api-numbering-hook.mjs"
NODE_BIN = shutil.which("node") or "node"


def run_node(js_code: str, env: dict | None = None) -> subprocess.CompletedProcess:
    merged_env = os.environ.copy()
    merged_env["GEMINI_NUMBERING_HOOK_NO_AUTO"] = "1"
    if env:
        merged_env.update(env)
    return subprocess.run(
        [NODE_BIN, "--input-type=module", "-e", js_code],
        capture_output=True,
        text=True,
        env=merged_env,
        check=False,
    )


class GeminiMessageNumberingTests(unittest.TestCase):
    def test_chat_completions_numbering_and_prefix_stability(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ applyMessageNumbering }} from {json.dumps(HOOK.as_uri())};

        const turn1Req = {{
          model: 'gemini-hydrogen',
          messages: [
            {{ role: 'system', content: 'System rules' }},
            {{ role: 'user', content: 'First prompt' }},
            {{ role: 'assistant', content: null, tool_calls: [{{ id: 'c1', type: 'function', function: {{ name: 'bash', arguments: '{{}}' }} }}] }},
            {{ role: 'tool', tool_call_id: 'c1', content: 'tool out' }},
            {{ role: 'user', content: 'Second prompt' }},
          ],
        }};
        const numbered1Buf = applyMessageNumbering(Buffer.from(JSON.stringify(turn1Req)), '/v1/chat/completions');
        const numbered1 = JSON.parse(numbered1Buf.toString('utf8'));

        assert.equal(numbered1.messages[0].content, 'System rules');
        assert.equal(numbered1.messages[1].content, '[Message #1]\\nFirst prompt');
        assert.equal(numbered1.messages[2].content, null);
        assert.equal(numbered1.messages[3].content, '[Message #3]\\ntool out');
        assert.equal(numbered1.messages[4].content, '[Message #4]\\nSecond prompt');

        const again = JSON.parse(applyMessageNumbering(numbered1Buf, '/v1/chat/completions').toString('utf8'));
        assert.deepEqual(again, numbered1);

        const turn2Req = {{
          model: 'gemini-hydrogen',
          messages: [
            ...turn1Req.messages,
            {{ role: 'assistant', content: 'Reply 2' }},
            {{ role: 'user', content: 'Third prompt' }},
          ],
        }};
        const numbered2 = JSON.parse(applyMessageNumbering(Buffer.from(JSON.stringify(turn2Req)), '/v1/chat/completions').toString('utf8'));
        assert.deepEqual(numbered2.messages.slice(0, 5), numbered1.messages);
        assert.equal(numbered2.messages[5].content, 'Reply 2');
        assert.equal(numbered2.messages[6].content, '[Message #6]\\nThird prompt');

        const multiReq = {{
          model: 'gemini-hydrogen',
          messages: [
            {{ role: 'user', content: [{{ type: 'image_url', image_url: {{ url: 'data:image/png;base64,AA' }} }}, {{ type: 'text', text: 'Look' }}] }},
          ],
        }};
        const multiOut = JSON.parse(applyMessageNumbering(Buffer.from(JSON.stringify(multiReq)), '/v1/chat/completions').toString('utf8'));
        assert.equal(multiOut.messages[0].content[0].image_url.url, 'data:image/png;base64,AA');
        assert.equal(multiOut.messages[0].content[1].text, '[Message #1]\\nLook');
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_responses_api_numbering(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ applyMessageNumbering }} from {json.dumps(HOOK.as_uri())};

        const respReq = {{
          model: 'gemini-hydrogen',
          instructions: 'Top instructions',
          input: [
            {{ type: 'message', role: 'user', content: [{{ type: 'input_text', text: 'Ask 1' }}] }},
            {{ type: 'reasoning', id: 'rs_1', summary: [] }},
            {{ type: 'function_call', call_id: 'fc_1', name: 'bash', arguments: '{{}}' }},
            {{ type: 'function_call_output', call_id: 'fc_1', output: 'ls result' }},
            {{ type: 'input_text', text: 'Ask 2' }},
          ],
        }};
        const out = JSON.parse(applyMessageNumbering(Buffer.from(JSON.stringify(respReq)), '/v1/responses').toString('utf8'));
        assert.equal(out.instructions, 'Top instructions');
        assert.equal(out.input[0].content[0].text, '[Message #1]\\nAsk 1');
        assert.equal(out.input[3].output, '[Message #3]\\nls result');
        assert.equal(out.input[4].text, '[Message #4]\\nAsk 2');
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_http_preload_integration(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ installHttpNumberingHook }} from {json.dumps(HOOK.as_uri())};

        installHttpNumberingHook();

        const observed = [];
        const server = http.createServer(async (req, res) => {{
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const raw = Buffer.concat(chunks);
          observed.push({{
            url: req.url,
            contentLengthHeader: req.headers['content-length'],
            actualBytes: raw.length,
            body: JSON.parse(raw.toString('utf8')),
          }});
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{ ok: true }}));
        }});

        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        try {{
          const r1 = await fetch(`http://127.0.0.1:${{port}}/v1/chat/completions`, {{
            method: 'POST',
            headers: {{ 'Content-Type': 'application/json' }},
            body: JSON.stringify({{
              model: 'gemini-hydrogen',
              messages: [
                {{ role: 'system', content: 'sys' }},
                {{ role: 'user', content: 'one' }},
                {{ role: 'assistant', content: 'two' }},
                {{ role: 'user', content: 'three' }},
              ],
            }}),
          }});
          assert.equal(r1.status, 200);
          assert.equal(observed[0].body.messages[0].content, 'sys');
          assert.equal(observed[0].body.messages[1].content, '[Message #1]\\none');
          assert.equal(observed[0].body.messages[2].content, 'two');
          assert.equal(observed[0].body.messages[3].content, '[Message #3]\\nthree');
          assert.equal(Number(observed[0].contentLengthHeader), observed[0].actualBytes);

          const r2 = await fetch(`http://127.0.0.1:${{port}}/admin/api/test`, {{
            method: 'POST',
            headers: {{ 'Content-Type': 'application/json' }},
            body: JSON.stringify({{ messages: [{{ role: 'user', content: 'admin' }}] }}),
          }});
          assert.equal(r2.status, 200);
          assert.equal(observed[1].body.messages[0].content, 'admin');
        }} finally {{
          server.close();
        }}
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, res.stderr)


if __name__ == "__main__":
    unittest.main()
