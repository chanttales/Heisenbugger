"""A small ledger with a bug that hides.

Four tellers move money between accounts for ten seconds, then an audit checks that no money was made or lost. Now and
then the audit fails. The log says so at the end, but the money went missing long before, and nothing said a word.

(The bug, if you want to look for it yourself first, is explained in README.md.)
"""
import os
import sys
import threading
import time
from random import SystemRandom

# Drawn from the kernel, not from a seed in this process's memory: forks of one machine share the memory, and would
# otherwise all make the very same choices.
random = SystemRandom()

ACCOUNTS = 64
SECONDS = float(os.environ.get("LEDGER_SECONDS", "10"))
WITH_FEE = float(os.environ.get("LEDGER_FEE_SHARE", "0.0002"))

balances = {account: 1000 for account in range(ACCOUNTS)}
fees = 0
lock = threading.Lock()
started = time.monotonic()
ends = started + SECONDS


def say(what):
    print(f"{time.monotonic() - started:7.3f}s {what}", flush=True)


def quote():
    """Asks the pricing service what a transfer costs."""
    time.sleep(0.002)
    return 1


def transfer(source, target, amount):
    with lock:
        balances[source] -= amount
        balances[target] += amount


def transfer_with_fee(source, target, amount):
    global fees
    balance = balances[source]
    fee = quote()
    with lock:
        balances[source] = balance - amount - fee
        balances[target] += amount
        fees += fee


def teller(name):
    done = 0
    while time.monotonic() < ends:
        source, target = random.sample(range(ACCOUNTS), 2)
        if random.random() < WITH_FEE:
            transfer_with_fee(source, target, random.randint(1, 50))
        else:
            transfer(source, target, random.randint(1, 50))
        done += 1
        if done % 200 == 0:
            say(f"teller {name}: {done} transfers")
        time.sleep(0.004)


tellers = [threading.Thread(target=teller, args=(name,)) for name in "ABCD"]
for each in tellers:
    each.start()
for each in tellers:
    each.join()

total, expected = sum(balances.values()) + fees, ACCOUNTS * 1000
if total != expected:
    say(f"AUDIT FAILED: the books hold {total}, not {expected}")
    sys.exit(1)
say("audit passed")
