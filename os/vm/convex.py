"""Answers a Controller as Nemu's Convex does: convex.py CERTIFICATE KEY.

Accepts every registration without checking its signature, and prints each
request as "PATH BODY". The shapes are those of
platform/core/src/lan_tests/fake_convex.rs.
"""
import base64
import http.server
import json
import ssl
import sys
import time


def session():
    return {"token": "controller-session", "expiresAt": int((time.time() + 3600) * 1000)}


ANSWERS = {
    "/controllers/challenge": lambda: {"nonce": base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")},
    "/controllers/register": session,
    "/controllers/session": session,
    "/controllers/claim-window": lambda: {"ok": True},
    "/relay/pending": lambda: {"messages": []},
}


class Convex(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        print(self.path, body, flush=True)
        answer = ANSWERS.get(self.path)
        content = json.dumps(answer() if answer else {"error": "not_found"}).encode()
        self.send_response(200 if answer else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *_):
        pass


tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(sys.argv[1], sys.argv[2])
server = http.server.ThreadingHTTPServer(("127.0.0.1", 443), Convex)
server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
# Core's live connection trusts public certificates only, and gives up here.
server.handle_error = lambda *_: None
server.serve_forever()
