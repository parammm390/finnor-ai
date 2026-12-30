import unittest
from lab.cases import public
from centropy.start import baseline


class StartTest(unittest.TestCase):
    def test_posted(self):
        self.assertEqual(baseline(public())["action"], "local")
        self.assertEqual(baseline(public("stop"))["action"], "stop")
