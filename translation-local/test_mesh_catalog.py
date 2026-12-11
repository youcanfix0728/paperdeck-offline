import unittest

from mesh_catalog import database, lookup, page_forms
from terminology import Terminology


class MeshCatalogTests(unittest.TestCase):
    def test_whole_release_and_ambiguous_common_words(self):
        self.assertEqual(database().execute('SELECT count(*) FROM descriptors').fetchone()[0], 31110)
        self.assertEqual(lookup('lead')[0]['heading'], 'Lead')
        self.assertEqual(page_forms([{'text': 'This may lead to a cold room.'}]), [])
        self.assertTrue(lookup('renal insufficiency, chronic'))

    def test_page_lookup_preserves_source_and_respects_user_rules(self):
        text = 'Chronic kidney disease, insulin resistance and imatinib were studied.'
        blocks = [{'id': 'p1', 'text': text}]
        rules = [{'action': 'ignore', 'source': 'insulin resistance'}]
        policy = Terminology([], {'fullMesh': True, 'rules': rules}, blocks)
        self.assertEqual([value for _, value in policy.targets(text)], ['Chronic kidney disease', 'imatinib'])
        self.assertFalse(Terminology([], {}, blocks).targets(text))

    def test_phrase_matching_cannot_cross_an_unrelated_sentence_or_block(self):
        self.assertFalse(page_forms([{'text': 'insulin. Resistance'}]))
        self.assertFalse(page_forms([{'text': 'insulin'}, {'text': 'resistance'}]))

