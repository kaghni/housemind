"""Start the server with its settings passed as arguments, logging to a file.

Task Scheduler cannot set environment variables on an action, and pythonw.exe
(no console window) has no stdout, so this sets both up and then runs the
normal server entry point.

    pythonw.exe windows\\run_server.py --dsn "dbname=housemind" --port 8787 --log C:\\...\\housemind-server.log
"""

import argparse
import os
import sys
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent.parent


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dsn", required=True)
    parser.add_argument("--port", required=True)
    parser.add_argument("--log", required=True)
    args = parser.parse_args()

    os.environ["HIVEMIND_LOCAL_DSN"] = args.dsn
    os.environ["HIVEMIND_LOCAL_PORT"] = str(args.port)
    log = open(args.log, "a", buffering=1, encoding="utf-8")
    sys.stdout = sys.stderr = log

    sys.path.insert(0, str(SERVER_DIR))
    from hivemind_local.server import main as serve

    serve()


if __name__ == "__main__":
    main()
