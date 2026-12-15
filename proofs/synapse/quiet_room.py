"""Characterize Synapse's default retention on synthetic encrypted-event envelopes."""

import json
from importlib.metadata import version

from synapse.visibility import filter_and_transform_events_for_client
from tests.rest.client.test_retention import RetentionTestCase
from tests.unittest import override_config


class QuietRoom(RetentionTestCase):
    """Run with the pinned upstream test harness, a virtual clock and disposable SQLite."""

    def envelope(self, room, marker):
        # Synthetic marker only. This measures storage, never encryption.
        response = self.helper.send_event(
            room, "m.room.encrypted", {"ciphertext": marker}, tok=self.token
        )
        return response["event_id"]

    def stored_marker(self, event_id):
        record = self.get_success(
            self.store.db_pool.simple_select_one_onecol(
                table="event_json",
                keyvalues={"event_id": event_id},
                retcol="json",
                allow_none=True,
            )
        )
        return None if record is None else json.loads(record)["content"]["ciphertext"]

    def visible(self, event_id):
        events = self.get_success(self.store.get_events_as_list([event_id]))
        self.assertEqual(len(events), 1)
        result = self.get_success(
            filter_and_transform_events_for_client(
                self.hs.get_storage_controllers(), self.user_id, events
            )
        )
        return any(item.event.event_id == event_id for item in result)

    @override_config(
        {
            "retention": {
                "enabled": True,
                "default_policy": {"max_lifetime": "7d"},
                "allowed_lifetime_max": "7d",
                "purge_jobs": [{"interval": "1h"}],
            }
        }
    )
    def test_storage_after_expiry(self):
        self.assertEqual(version("matrix-synapse"), "1.167.0")
        quiet = self.helper.create_room_as(self.user_id, tok=self.token)
        busy = self.helper.create_room_as(self.user_id, tok=self.token)
        only = self.envelope(quiet, "single")
        older = self.envelope(busy, "older")
        self.assertTrue(self.visible(only))
        self.assertEqual(self.stored_marker(only), "single")
        self.assertEqual(self.stored_marker(older), "older")

        day = 24 * 60 * 60
        self.reactor.advance(4 * day)
        newer = self.envelope(busy, "newer")
        self.assertTrue(self.visible(only))
        self.reactor.advance(4 * day)

        # A successful characterization here rules out this policy for the beta.
        self.assertIsNone(self.stored_marker(older), "purge control did not run")
        self.assertEqual(self.stored_marker(newer), "newer")
        self.assertTrue(self.visible(newer))
        self.assertFalse(self.visible(only))
        self.assertEqual(self.stored_marker(only), "single")
