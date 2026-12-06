import unittest

from scientific_literals import restore_literals, restore_markers
from terminology import Terminology
from translate import normalize_paper_terms, process_request


class TerminologyTest(unittest.TestCase):
    def test_single_reading_keeps_negation_and_does_not_guess_an_alignment(self):
        policy = Terminology([], {'dictionary': True})
        targets = policy.targets('Therapeutic drug monitoring was not performed.')
        self.assertEqual(policy.restore_single_reading(targets, '치료 약물 모니터링은 수행되지 않았다.'),
                         'Therapeutic drug monitoring은 수행되지 않았다.')
        for ambiguous in ['치료 약물 모니터링과 치료 약물 모니터링', '치료 약물 모니터링실에 도착했다.']:
            self.assertEqual(policy.restore_single_reading(targets, ambiguous), ambiguous)

    def test_expanded_glossary_matches_aliases_and_excludes_ambiguous_words(self):
        policy = Terminology([], {'dictionary': True})
        targets = policy.targets('Therapeutic drug monitoring and enterohepatic circulation were assessed.')
        self.assertEqual([term.headword for term, _ in targets], ['Drug Monitoring', 'Enterohepatic Circulation'])
        self.assertFalse(policy.targets('The panel received clearance to monitor the flow and the rate.'))
        self.assertFalse(policy.targets('CL, ER and IV were labels in the diagram.'))
        self.assertFalse(Terminology([], {}).targets('Therapeutic drug monitoring was performed.'))

    def test_glossary_forms_are_unambiguous_and_sourced(self):
        import json
        from terminology import LEXICON, SEPARATORS
        record = json.loads(LEXICON.read_text(encoding='utf-8'))
        owners = {}
        for entry in record['terms'] + record['readingTerms']:
            self.assertTrue(entry.get('id') or entry.get('reference'))
            for form in [entry['term'], *entry.get('forms', [])]:
                key = ' '.join(SEPARATORS.split(form.casefold()))
                self.assertEqual(owners.setdefault(key, entry['term']), entry['term'])

    def test_nested_terms_are_counted_once_in_the_translation(self):
        policy = Terminology([], {'dictionary': True})
        source = 'Compare the partition coefficient and the octanol-water partition coefficient.'
        full = 'partition coefficient와 octanol-water partition coefficient를 비교했다.'
        missing = 'octanol-water partition coefficient를 비교했다.'
        self.assertTrue(policy.satisfied(source, full))
        self.assertFalse(policy.satisfied(source, missing))
        stats = policy.stats([{'id': 'a', 'text': source}], [{'id': 'a', 'translation': missing}])
        self.assertEqual(stats['sources']['dictionary']['preserved'], 1)

    def test_compound_forms_are_protected_without_consuming_surrounding_prose(self):
        policy = Terminology([], {'dictionary': True})
        text = 'Tissue-to-plasma partition coefficients and n-octanol/water partition coefficient were compared.'
        self.assertEqual([value for _, value in policy.targets(text)],
                         ['Tissue-to-plasma partition coefficients', 'n-octanol/water partition coefficient'])
        self.assertEqual(policy.targets('The partition was moved and coefficients were estimated.'), [])
        self.assertEqual(policy.targets('The ratepayer requested clearance.'), [])

    def test_particle_choice_applies_only_after_marked_english_targets(self):
        policy = Terminology([], {'dictionary': True})
        source = 'The glomerular filtration rate was estimated.'
        self.assertEqual(policy.adjust_particles(source, 'glomerular filtration rate은 값이다.'),
                         'glomerular filtration rate는 값이다.')
        self.assertEqual(policy.adjust_particles(source, 'glomerular filtration rate이라는 값'),
                         'glomerular filtration rate이라는 값')

    def test_user_rules_override_longer_automatic_or_dictionary_matches(self):
        policy = Terminology(['Glomerular Filtration Rate', 'doxorubicin exposure'], {
            'dictionary': True,
            'rules': [
                {'action': 'ignore', 'source': 'Glomerular Filtration Rate'},
                {'action': 'force_map', 'source': 'Doxorubicin', 'target': '독소루비신'},
            ],
        })
        source = 'Doxorubicin exposure and glomerular filtration rate were measured.'
        masked, values, deferred = policy.mask(source)
        self.assertEqual(values, ['독소루비신'])
        self.assertEqual(restore_markers(restore_literals(masked, values, deferred), deferred),
                         '독소루비신 exposure and glomerular filtration rate were measured.')

    def test_case_sensitive_identifiers_and_scientific_literals(self):
        policy = Terminology([], {'rules': [{'action': 'keep', 'source': 'MET'}]})
        masked, values, deferred = policy.mask('We met the team before measuring MET in 5 mL.')
        self.assertEqual(deferred, {0: 'MET'})
        self.assertEqual(masked, 'We met the team before measuring PXQ0001 in PXQ0002.')
        self.assertEqual(values, ['MET', '5 mL'])
        self.assertIsNone(restore_literals('PXQ0001 and PXQ0001', values))

    def test_dictionary_and_auto_spans_are_counted_independently(self):
        policy = Terminology(['separate groups', 'doxorubicin'], {'dictionary': True})
        blocks = [{'id': 'one', 'text': 'doxorubicin was evaluated in separate groups.'},
                  {'id': 'two', 'text': 'doxorubicin was evaluated again.'}]
        counts = policy.stats(blocks, [{'id': 'one', 'translation': 'doxorubicin을 separate groups에서 평가했다.'}])
        self.assertEqual(counts['sources']['dictionary'], {'matched': 2, 'preserved': 1, 'unique': 1})
        self.assertEqual(counts['sources']['automatic'], {'matched': 1, 'preserved': 1, 'unique': 1})

    def test_general_korean_normalization_cannot_overwrite_a_protected_drug_name(self):
        source = 'The effect of doxorubicin was measured.'
        policy = Terminology([], {'dictionary': True})
        _, values, deferred = policy.mask(source)
        normalized = normalize_paper_terms(source, restore_literals('PXQ0001의 효과를 측정했다.', values, deferred))
        self.assertEqual(restore_markers(normalized, deferred), 'doxorubicin의 효과를 측정했다.')

    def test_unreadable_term_stays_in_the_denominator(self):
        result = process_request({
            'blocks': [{'id': 'one', 'text': 'Paclitaxel \ufffd was measured.'}],
            'terminology': {'dictionary': True, 'rules': []},
        })
        self.assertEqual(result['skipped'], ['one'])
        self.assertEqual(result['terminology']['sources']['dictionary']['matched'], 1)
        self.assertEqual(result['terminology']['sources']['dictionary']['preserved'], 0)


if __name__ == '__main__':
    unittest.main()
