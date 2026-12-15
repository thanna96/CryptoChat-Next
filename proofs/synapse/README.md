# Does the last message leave storage?

This is an isolated characterization of [Synapse 1.167.0](https://pypi.org/project/matrix-synapse/1.167.0/). A successful run reproduces a **failure of the beta deletion requirement**. It makes no network connections during the test. The setup downloads the server, its source tests and their dependencies.

Run from the repository root in a disposable shell with Python 3.13, a C compiler, Rust, Cargo and the platform build tools for Synapse. Use a temporary directory outside the checkout. The upstream harness supplies an in-process server, a virtual clock and a disposable SQLite database. Leave any external database or test configuration unset.

```sh
set -eu
unset SYNAPSE_POSTGRES SYNAPSE_POSTGRES_HOST SYNAPSE_POSTGRES_USER SYNAPSE_POSTGRES_PASSWORD
work=$(mktemp -d)
cp proofs/synapse/quiet_room.py "$work/"
cd "$work"
python3.13 -m venv venv
. venv/bin/activate
curl -fsSL -o source.tar.gz https://files.pythonhosted.org/packages/2c/6a/5ba666328586a41320e17c4410ea1f9a37f6ff4a669150d2e62b5b4114c5/matrix_synapse-1.167.0.tar.gz
echo '8c50cda1eb05d4cf6d07caa4b3e0ad2207e8b524c40084b2bc4c95e0ed9e7cbc  source.tar.gz' | shasum -a 256 -c -
tar -xzf source.tar.gz --strip-components=1 matrix_synapse-1.167.0/tests
python -m pip install ./source.tar.gz parameterized==0.9.0
python -m pip check
python -m twisted.trial tests.rest.client.test_retention quiet_room.QuietRoom.test_storage_after_expiry
```

The expected result is **13 tests passed**. Twelve come from [upstream](https://github.com/element-hq/synapse/blob/v1.167.0/tests/rest/client/test_retention.py). [The extra test](quiet_room.py) sends one opaque marker in each of two rooms using the encrypted event type. Only the busy room gets another event on day four. The test explicitly enables a seven-day maximum with hourly purge jobs in both rooms. [Synapse ships with retention disabled](https://github.com/element-hq/synapse/blob/v1.167.0/synapse/config/retention.py#L50).

| Day eight                   | Visible through the client filter | Payload in the event_json table |
| --------------------------- | --------------------------------- | ------------------------------- |
| Only event in quiet room    | No                                | Present                         |
| First event in busy room    | Already purged                    | Absent                          |
| Day-four event in busy room | Yes                               | Present                         |

The busy room controls for a disabled or broken purge job. The quiet room checks both the client filter and the original stored marker. The marker exercises retention alone. It carries no real ciphertext, message or key. This test covers neither PostgreSQL nor backups. Recheck both before accepting any alternative retention mechanism.

Discard the temporary directory, including Trial logs and the test database, after inspection. Do not upload raw test logs.
