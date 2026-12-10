#!/usr/bin/env python3
"""image_probe.py - ask a running FPGA which image it is (protocol 0x17 -> 0x18).

The upgrade CLI has no command for this: --info/--versions describe the *flash
slots*, not the image currently executing. 0x17 returns IMAGE_SLOT + BUILD_ID
straight out of the running RTL, so it is the A-class proof that an IPROG (or a
power-cycle) really landed in the intended slot.

Frame: AA55 | Cmd | Seq(2 BE) | Len(2 BE) | Payload | CRC16(2 BE) | 55AA
CRC16: Modbus (init 0xFFFF, poly 0xA001), computed over Cmd..Payload *and* the
AA55 head -- the RTL accumulates rx_crc for byte index < payload+7, i.e. it
includes the header.

Usage:
  python image_probe.py [--ip 192.168.0.100] [--port 54321] [--timeout 2.0] [--raw]

Exit codes: 0 image identified, 1 no/short answer, 2 usage or socket error.
"""

import argparse
import socket
import struct
import sys

MAGIC_HEAD = b"\xAA\x55"
MAGIC_TAIL = b"\x55\xAA"


def crc16_modbus(data):
    crc = 0xFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc & 0xFFFF


def build_frame(cmd, seq, payload=b""):
    body = struct.pack(">BHH", cmd & 0xFF, seq & 0xFFFF, len(payload)) + payload
    crc = crc16_modbus(MAGIC_HEAD + body)
    return MAGIC_HEAD + body + struct.pack(">H", crc) + MAGIC_TAIL


def parse_frame(buf):
    if len(buf) < 11 or buf[0:2] != MAGIC_HEAD or buf[-2:] != MAGIC_TAIL:
        raise ValueError("not a frame: %s" % buf.hex())
    cmd = buf[2]
    seq = struct.unpack(">H", buf[3:5])[0]
    plen = struct.unpack(">H", buf[5:7])[0]
    payload = buf[7:7 + plen]
    crc_rx = struct.unpack(">H", buf[7 + plen:9 + plen])[0]
    if crc16_modbus(buf[0:7 + plen]) != crc_rx:
        raise ValueError("CRC mismatch (frame %d payload crc %04x)" % (plen, crc_rx))
    return cmd, seq, payload


def exchange(sock, cmd, seq, payload=b"", expect=None, timeout=2.0):
    sock.settimeout(timeout)
    sock.send(build_frame(cmd, seq, payload))
    deadline_tries = 3
    last = None
    for _ in range(deadline_tries):
        try:
            data, _ = sock.recvfrom(2048)
        except socket.timeout:
            last = "timeout waiting for reply to cmd 0x%02X" % cmd
            continue
        try:
            rcmd, rseq, rpay = parse_frame(data)
        except ValueError as exc:
            last = str(exc)
            continue
        if expect is not None and rcmd != expect:
            last = "unexpected response 0x%02X (want 0x%02X)" % (rcmd, expect)
            continue
        if rseq != seq:
            last = "sequence mismatch: %d != %d" % (rseq, seq)
            continue
        return rcmd, rpay
    raise RuntimeError(last or "no reply")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ip", default="192.168.0.100")
    ap.add_argument("--port", type=int, default=54321)
    ap.add_argument("--timeout", type=float, default=2.0)
    ap.add_argument("--local-port", type=int, default=0,
                    help="bind this UDP port (default: same as --port, because "
                         "the design always replies to its fixed port 54321)")
    ap.add_argument("--raw", action="store_true", help="also dump the 0x18 payload hex")
    args = ap.parse_args()
    if not args.local_port:
        args.local_port = args.port

    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        # The RTL sends its answer to a constant port (54321), not to the
        # source port, so the host must own that port to see the reply.
        sock.bind(("", args.local_port))
        sock.connect((args.ip, args.port))
    except OSError as exc:
        print("socket error: %s (is upgrade-cli running?)" % exc)
        return 2

    try:
        _, caps = exchange(sock, 0x01, 0, b"", expect=0x02, timeout=args.timeout)
        print("handshake ok, caps=%s" % caps.hex())
        _, pay = exchange(sock, 0x17, 1, b"", expect=0x18, timeout=args.timeout)
    except (RuntimeError, OSError) as exc:
        print("FAIL: %s" % exc)
        return 1

    if len(pay) != 5:
        print("FAIL: 0x18 payload is %d bytes, expected 5" % len(pay))
        return 1
    image_slot = pay[0]
    build_id = struct.unpack(">I", pay[1:5])[0]
    print("image_slot=%d build_id=0x%08X" % (image_slot, build_id))
    if args.raw:
        print("raw=%s" % pay.hex())
    return 0


if __name__ == "__main__":
    sys.exit(main())
