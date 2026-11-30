"""Start the enrolled command only after its exact PID/start time has been fsynced."""

import os
import sys

if __name__ == "__main__":
    fd = int(sys.argv[1])
    try:
        committed = os.read(fd, 1) == b"1"
    finally:
        os.close(fd)
    if not committed:
        sys.exit(75)
    os.execv(sys.argv[2], sys.argv[2:])
