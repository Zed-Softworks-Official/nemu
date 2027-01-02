"""Gives QEMU's monitor one command and prints its answer: monitor.py COMMAND."""
import socket
import sys

PROMPT = b"(qemu) "

connection = socket.socket(socket.AF_UNIX)
connection.settimeout(10)
connection.connect("monitor.sock")


def read_to_prompt():
    answer = b""
    while not answer.endswith(PROMPT):
        received = connection.recv(4096)
        if not received:
            sys.exit("QEMU's monitor closed")
        answer += received
    return answer[: -len(PROMPT)].decode()


read_to_prompt()
connection.sendall(f"{sys.argv[1]}\n".encode())
# Up to the next prompt, or QEMU may never run it. The first line is the command.
answer = read_to_prompt().partition("\n")[2].strip()
if answer.startswith("Error"):
    sys.exit(answer)
if answer:
    print(answer)
