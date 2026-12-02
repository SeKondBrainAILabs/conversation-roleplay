import unittest

from ux import Capabilities, Choice, KoraUX, ReplyBrief


class UXDecisionTests(unittest.IsolatedAsyncioTestCase):
    async def test_clarification_overrides_a_misleading_proposal(self):
        async def invalid(_):
            self.fail("no model call should be made for unresolved facts")
        brief = ReplyBrief("Please choose.", question="Which child?", scope="confirm",
                           proposal="Friday 5:30?", current_action=True, choices=(Choice("a", "Confirm"),))
        self.assertEqual((await KoraUX(invalid).present(brief, Capabilities(True))).format, "clarify")

    async def test_confirm_uses_only_current_grounded_controls(self):
        choice = Choice("known-proposal-confirm", "Confirm")
        for live, supported in ((True, True), (False, True), (True, False)):
            with self.subTest(live=live, supported=supported):
                brief = ReplyBrief("Reply to confirm today's tennis.", proposal="Tennis 5:30?",
                                   choices=(choice,), scope="confirm", current_action=live)
                result = await KoraUX().present(brief, Capabilities(confirmation_card=supported))
                self.assertEqual(result.format, "confirmation_card" if live and supported else "text")
                self.assertEqual(result.choices, (choice,) if live and supported else ())

    async def test_model_can_choose_an_allowed_presentation_but_not_overwrite_labels(self):
        async def text(payload):
            self.assertEqual(set(payload), {"scope", "allowedFormats", "optionCount", "spokenRequested"})
            return {"format": "text"}
        async def invented(_):
            return {"format": "confirmation_card", "choices": [{"id": "unsafe", "label": "Click me"}]}
        options = (Choice("approved", "Confirm"),)
        brief = ReplyBrief("Reply to confirm", proposal="Tennis 5:30?", scope="confirm", choices=options,
                           current_action=True)
        channel = Capabilities(confirmation_card=True)
        self.assertEqual((await KoraUX(text).present(brief, channel)).format, "text")
        self.assertEqual((await KoraUX(invented).present(brief, channel)).choices, options)

    async def test_list_voice_and_receipt_follow_channel_and_intent(self):
        ux = KoraUX()
        channel = Capabilities(confirmation_card=True, choice_list=True, voice=True)
        brief = ReplyBrief("Two slots work", proposal="Pick a time", scope="select", current_action=True,
                           choices=(Choice("first", "Friday 5:30"), Choice("second", "Friday 6:00")))
        self.assertEqual((await ux.present(brief, channel)).format, "choice_list")
        self.assertEqual((await ux.present(ReplyBrief("Practice your serve", spoken_requested=True), channel)).format,
                         "voice")
        self.assertEqual((await ux.present(ReplyBrief("Saved", scope="receipt", spoken_requested=True), channel)).format,
                         "text")

    async def test_collect_and_duplicate_choices_never_create_tappable_actions(self):
        ux = KoraUX()
        channel = Capabilities(confirmation_card=True, choice_list=True)
        for scope, expected in (("collect", "clarify"), ("confirm", "text"), ("select", "text")):
            brief = ReplyBrief("I need a time", scope=scope, proposal="Pick a time", current_action=True,
                               choices=(Choice("same", "Friday"), Choice("same", "Saturday")))
            result = await ux.present(brief, channel)
            self.assertEqual(result.format, expected)
            self.assertEqual(result.choices, ())
