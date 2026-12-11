"""Regression cases made from independent examples, no PDF IDs or fixed translations."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import translate as tr


def stub_model(decode):
    src = SimpleNamespace(encode=lambda x: [x])
    target = SimpleNamespace(id_to_piece=lambda x: x, decode=lambda h: h[0])
    engine = SimpleNamespace(translate_batch=lambda rows, **opts: [
        SimpleNamespace(hypotheses=[[v] for v in decode(row[0], opts)]) for row in rows])
    return patch.object(tr, 'model', return_value=(src, target, engine))


class ProseIntegrity(unittest.TestCase):
    def test_panel_and_group_sentence_boundaries(self):
        for label in ['Figure 7B–F.', 'Fig. 8a - D.', 'panel E.', 'cohort Q.', 'group B.', 'Appendix A.']:
            s = 'The observations are plotted in ' + label
            self.assertEqual(tr.sentences(s + ' Values were similar.'), [s, 'Values were similar.'])
        self.assertEqual(len(tr.sentences('Samples were stable. 4XYZ decreased.')), 2)
        self.assertEqual(len(tr.sentences('We asked J. Jones about Dr. Kim and Fig. 2.')), 1)
        self.assertEqual(len(tr.sentences('The rate was 1.23 mg. The rate changed.')), 2)

    def test_omitted_numberless_sentence_gets_own_decoding(self):
        first = 'Measurements are shown in Figure 6A–D.'
        second = 'However, the remaining samples were not reliable.'
        def decode(s, _):
            if 'However' in s and 'Figure' not in s:
                return ['그러나 나머지 시료는 신뢰할 수 없었다.']
            return ['측정치는 그림 6A–D에 제시하였다.']
        with stub_model(decode):
            r = tr.translate([dict(id='p', text=first+' '+second)], include_drafts=True)
        self.assertIn('나머지 시료', r['translations'][0]['translation'])

    def test_short_candidate_cannot_pass_on_numbers_alone(self):
        s = 'The average rate increased for the remaining participants after adjustment for age and sex.'
        self.assertEqual(tr.rejection_reason(s, '결과다.'), 'incomplete_prose')
        with stub_model(lambda *_: ['결과다.']):
            r = tr.translate([dict(id='p', text=s)], include_drafts=True)
        self.assertEqual(r['issues'][0]['reason'], 'incomplete_prose')
        self.assertEqual(r['partial'], ['p'])
        self.assertTrue(r['translations'])

    def test_comparison_relation_reranks_without_inventing_a_winner(self):
        s = 'The analysis showed an advantage for the extended model.'
        with stub_model(lambda _, opts: ['모델을 분석하였다.'] + (
                ['분석에서 확장 모형이 우세했다.'] if opts['num_hypotheses'] > 1 else [])):
            r = tr.translate([dict(id='p', text=s)], include_drafts=True)
        self.assertIn('우세', r['translations'][0]['translation'])
        self.assertFalse(r['issues'])

    def test_cohort_rows_are_atomic_even_when_intro_needs_review(self):
        tail = 'AA – ME: −5%, SD: 1.2%; BB – ME: 3%, SD: 0.8%.'
        sentence = 'The estimates showed an advantage for the combined model: ' + tail
        with stub_model(lambda *_: ['모델을 분석하였다.']):
            r = tr.translate([dict(id='p', text=sentence)], include_drafts=True)
        self.assertTrue(r['translations'][0]['translation'].endswith(tail))
        self.assertEqual(r['issues'][0]['reason'], 'incomplete_prose')
        self.assertEqual(r['drafts'][0]['sentences'][0]['text'], sentence)
        self.assertIsNone(tr.statistical_tail('Study results were as follows: SD: 1%; SD: 3% after adjustment.'))

    def test_binding_must_follow_quantity(self):
        for src, tgt in [('A: 5 mg, B: 3 mg', 'A: 3 mg, B: 5 mg'),
                         ('12 (ABC_{XX}) and 7-fold (ABC_{YY})', '12 (ABC_{YY}) 및 7배 (ABC_{XX})'),
                         ('EX: 19%, SD: 25%', 'EX: 19%, SD: 25 mg')]:
            self.assertTrue(tr.changed_bindings(src, tgt))
            self.assertFalse(tr.changed_bindings(src, src))

    def test_do_not_guess_ambiguous_minus(self):
        self.assertEqual(tr.signed_percentages('Group Q (−7.5%)', 'Q (⁇ 7.5%)'), 'Q (−7.5%)')
        self.assertEqual(tr.signed_percentages('−8% and 8%', '8% 및 8%'), '8% 및 8%')
        self.assertEqual(tr.signed_percentages('4-8%', '4–8%'), '4–8%')
        self.assertEqual(tr.signed_percentages('−7%', '+7%'), '+7%')

    def test_context_and_units(self):
        self.assertIn('both groups', tr.study_arm_names('Exposure in both arms.', 'Exposure in both arms.'))
        self.assertEqual(tr.study_arm_names('The left arm was raised.', 'The dose was given.'), 'The left arm was raised.')
        self.assertEqual(tr.quantities('8- and 16-hour periods'), tr.quantities('8시간과 16시간'))
        self.assertIsNone(tr.rejection_reason('Drug (5 mg) was measured in both arms.', '두 군에서 약물(5 mg)을 측정하였다.'))

    def test_index_cleanup_is_source_constrained(self):
        self.assertEqual(tr.normalize_restored_indices('x_{1/3}', '값 x_{ 1/3 }'), '값 x_{1/3}')
        self.assertEqual(tr.normalize_restored_indices('x_{1/2}', '값 x_{ 1/3 }'), '값 x_{ 1/3 }')
