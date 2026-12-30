# When an approval changes while the money is moving

The [AAuth payment examples](https://github.com/openid/aauth/issues/8#issuecomment-7765544035) walk through one step at a time: a person approves, a status is checked, a payment runs or doesn't. We wrote a small test bank for them and then let two things happen at once.

All six versions of the bank pass every example. Four of them still pay after a revocation they have already recorded.

| How the bank pays | One decision, two tokens | Revoked between check and payment | Decision ends in between | First of two signers revoked in between |
| --- | --- | --- | --- | --- |
| Checks, then pays | **Pays twice** | **Pays** | **Pays** | **Pays** |
| Checks, then pays and claims the decision | Pays once | **Pays** | **Pays** | **Pays** |
| Checks and pays in one transaction | **Pays twice** | **Pays** | **Pays** | **Pays** |
| Checks and pays in one serializable transaction | Pays once | **Pays** | **Pays** | **Pays** |
| Locks, reads again, then pays | Pays once | Refuses | Refuses | Waits for a new decision |
| The same, with a clock it can't lock | Pays once | Refuses | Refuses | Waits for a new decision |

In this table we hold the payment right after its first check, let the other request finish, and then let the payment go on.

It also happens without holding anything. We sent both requests together 200 times for each cell. In the run saved in [`results`](results/), the two banks that can pay twice did so in all 400 tries. A payment after the revocation came up 14, 15, 14 and 81 times in the first four banks, and never in the last two. How often depends on timing and load, so don't read these as rates.

## Why one transaction isn't enough

The payment read the status before the revocation was recorded. "Payment first, revocation second" is an order the database accepts, even at its strictest setting, although the revocation was committed first. Nothing tells the bank that its answer is out of date.

What worked was to lock the rows the decision depends on, read them again under the lock, and pay before letting go. In the fifth bank those are the hold, its approvals, the decisions, the status list and the clock.

A lock can't cover a payment that leaves the bank. When the reply to an outside transfer was lost, sending it again paid twice in 200 of 200 runs. Reserving the decision first and looking the transfer up afterwards paid once in 200 of 200.

## A clock the bank can't lock

The fifth bank keeps its clock in a row, so time stops while it pays. A real clock keeps going. The sixth bank locks everything else, then records the payment and reads the clock in the same statement. It checks the approval again with that reading and takes the payment back if the answer has changed.

Holding the payment after its last check shows the difference:

| Held after the last check | Revoked | Decision ends | First of two signers revoked |
| --- | --- | --- | --- |
| Locks the clock too | Pays; the revocation waits | Pays; the clock waits | Pays; the revocation waits |
| Can't lock the clock | Pays; the revocation waits | Refuses | Pays; the revocation waits |

We use the rule [proposed in the AAuth thread](https://github.com/openid/aauth/issues/8#issuecomment-8213739482). A payment's time is the clock reading stored with it, or the clock when the hold is released if that is later. A payment at or after the decision's end fails.

The second half of that rule is needed. The serializable bank stored 10:10 when the clock already said 10:15. We also changed the sixth bank to store the time of its earlier check. That copy passed every example, and only the clock at release showed that it paid late.

There is still a small gap between the reading and the commit. We don't hold the payment there, because the reading is what counts.

## What the examples leave open

- In case 2 the approval pays at once. In case 3 the same approval waits for a later step. The inputs are the same, so a test program has to look ahead to know which one is meant. A field that says "approved, not presented yet" would settle it.
- Every step has one time for both the check and the payment. That can't show what happens between the two.

We ran the 54 published sequences and three more for [two signers with different end times](https://github.com/openid/aauth/issues/8#issuecomment-8136018719), which are planned as 11k. We also broke the fifth bank in six ways, one at a time. The examples caught all six.

## Run it

You need Node.js 22 or later and a local PostgreSQL database that you can create a schema in.

```sh
npm install
npm test
PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGDATABASE=postgres npm start
```

`npm start` reads the examples from the AAuth issue and stops if their SHA-256 has changed. Set `FIXTURE_FILE` to use a saved copy. It creates a schema with a random name, runs everything in about a minute, writes `results/`, and removes the schema. It exits with 1 if a result differs from the tables.

## Limits

Everything here is made up: the bank, the people, the invoices and the outside payment channel. It ran on one computer with PostgreSQL 14. The clock is part of the input. The bank can only act on a revocation that has reached its own database. A run without a late payment doesn't prove there can't be one.
