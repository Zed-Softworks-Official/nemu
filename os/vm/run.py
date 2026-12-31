"""Runs the shell script on stdin as root in the VM: run.py SECONDS.

nemu-test-shell.service in the guest reads "ID BASE64(script)" lines and
answers "ID STATUS BASE64(output)". Exits with the script's status, or with 124
when no answer comes in time.
"""
import base64
import os
import socket
import sys

request = os.urandom(8).hex()
connection = socket.socket(socket.AF_UNIX)
connection.settimeout(float(sys.argv[1]))
try:
    connection.connect("/vm/shell.sock")
    script = base64.b64encode(sys.stdin.buffer.read()).decode()
    connection.sendall(f"{request} {script}\n".encode())
    for line in connection.makefile():
        answer = line.split()
        if answer and answer[0] == request:
            sys.stdout.buffer.write(base64.b64decode("".join(answer[2:])))
            sys.exit(int(answer[1]))
except OSError as error:
    print(f"no answer from the VM: {error}", file=sys.stderr)
sys.exit(124)
