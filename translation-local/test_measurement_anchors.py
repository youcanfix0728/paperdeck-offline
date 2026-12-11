import re
import unittest
import measurement_anchors as f

class ScientificAnchorTests(unittest.TestCase):
    def test_glossary_exposures_do_not_change_anatomy_or_statistic_bindings(self):
        from terminology import Terminology
        policy=Terminology(['exercise','radial diastolic'],{'rules':[{'source':'sleep','action':'force_map','target':'수면시간'}]})
        sentence=('Exercise and sleep were inversely and positively correlated, respectively, with femoral systolic '
                  '(r = -0.71; P < 0.02) and radial diastolic (r = 0.21; P < 0.05) blood pressures, after adjustment for age.')
        out=f.frame_translation(sentence,policy.exact_fragment)
        for text in ['Exercise의 경우 음의 상관관계','수면시간의 경우 양의 상관관계','대퇴 수축기혈압 (r = -0.71; P < 0.02)','radial diastolic (r = 0.21; P < 0.05)','연령']:
            self.assertIn(text,out)
        self.assertIsNone(f.frame_translation(sentence.replace('age.','an unknown covariate.'),policy.exact_fragment))

    def test_algebra_and_explicit_terminal_rate_definition(self):
        for src,want in [
            ('A value of 0.79 / λ y was used.','0.79/λ'),
            ('The CL/F divided by κa was recorded.','(CL/F)/κa'),
            ('the natural logarithm of 3 divided by βz, which was the terminal absorption rate constant','ln(3)/βz (βz = 말단 흡수 속도상수)'),
        ]:self.assertIn(want,[x.target for x in f.spans(src)])
        src='The delay was 0.45 divided by λz.'
        self.assertTrue(f.broken_notation(src,'이 값은 0.45/⁇z였다.'))
        self.assertTrue(f.broken_notation(src,'이 값은 λz/0.45였다.'))
        self.assertFalse(f.broken_notation(src,'이는 0.45를 λz로 나눈 값이다.'))

    def test_superscripts_and_fractions(self):
        self.assertTrue(f.broken_notation('I² was 70%.','I는 70%였다.'))
        for target in ['I²는 70%였다.','I^2는 70%였다.']:self.assertFalse(f.broken_notation('I² was 70%.',target))
        self.assertIn('834/2219 대 57/140',[x.target for x in f.spans('834/2219 vs. 57/140')])

    def test_site_phase_and_unit(self):
        self.assertIn('말초 이완기혈압 및 중심 이완기혈압',[x.target for x in f.spans('peripheral and central diastolic BP')])
        self.assertIn('상완 수축기혈압 및 상완 이완기혈압',[x.target for x in f.spans('brachial systolic and diastolic blood pressure')])
        s='The groups had similar weights (58.4 versus 67.2 kg).'
        self.assertTrue(f.physical_mismatch(s,'체중은 58.4세 및 67.2 kg였다.'))
        self.assertFalse(f.physical_mismatch(s,'체중은 58.4 대 67.2 kg였다.'))
        for s in ['The study weight = 72.2.','Participants were followed for 6 years.','Heights were adjusted by 10 kg/m².','central pressure in a chamber']:
            self.assertFalse(f.spans(s),s)

    def test_term_priority_and_markers(self):
        s='With brachial BP and I², use 0.48/λz.'
        masked,ss=f.mask(s,re.compile('brachial BP'));self.assertIn('brachial BP',masked);self.assertEqual(len(ss),2)
        self.assertEqual(f.restore('QVT8100 및 QVT8101',ss),'I² 및 0.48/λz')
        for candidate in ['QVT8101','QVT8101 QVT8100','QVT8100 QVT8100','QVT8100 QVT8101 QVT99']:
            self.assertIsNone(f.restore(candidate,ss))
        self.assertFalse(f.mask('QVT8100 and I².')[1])

    def test_cohort_mean_and_actual_body_weight(self):
        src='The mean age of 52.1 years and mean weight of 63.7 kg were recorded.'
        self.assertTrue(f.cohort_source(src))
        self.assertIn('평균 체중은 63.7',f.localize_cohort(src,'평균 나이는 52.1세이고 평균 가중치는 63.7 kg이었다.'))
        self.assertFalse(f.cohort_source('The mean of the observations was computed.'))

    def test_vessels_clearance_and_statistical_weights(self):
        for s,w in [('right ulnar artery','우측 척골동맥'),('common carotid artery','총경동맥'),
                    ('systolic and diastolic BP','수축기혈압 및 이완기혈압'),
                    ('oral dose (8 mg) divided by the AUC0-12h','경구 투여량(8 mg)/AUC0-12h'),
                    ('Study weight = 29; Q-term = 7.','가중치')]:
            self.assertIn(w,[x.target for x in f.spans(s)])
        self.assertFalse(f.spans('The weight = 29 in the shipping manifest.'))
        self.assertFalse(f.spans('Radial distance was estimated.'))

    def test_parallel_correlations_preserve_direction_and_covariates(self):
        s='Sleep and exercise were inversely and positively correlated, respectively, with radial systolic (r = 0.23) and brachial diastolic (r = 0.19) blood pressures, after adjustment for age and smoking.'
        result=f.frame_translation(s)
        for word in ['수면의 경우 음의','운동의 경우 양의','요골 수축기혈압 (r = 0.23)','상완 이완기혈압 (r = 0.19)','연령, 흡연']:self.assertIn(word,result)
        self.assertIsNone(f.frame_translation(s.replace('age and smoking','unlisted covariate')))
        self.assertIsNone(f.frame_translation(s.replace('respectively','sometimes')))

    def test_statistical_blocks_preserve_sd_relation_and_group(self):
        source='Among 14 patients, 8 were women, with a mean height of 156.1 cm (SD = 6.2), mean weight of 58.4 kg (SD = 9.1), and 6 were men, with a mean height of 172 cm (SD = 7.1), mean weight of 76.1 kg (SD = 8.7).'
        result=f.cohort_summary.complete_groups(source)
        for t in ['여성 8명','남성 6명','평균 신장 156.1 cm (SD = 6.2)','평균 체중 76.1 kg (SD = 8.7)']:self.assertIn(t,result)
        self.assertIsNone(f.cohort_summary.complete_groups(source.replace('patients,','patients, excluding minors,')))
        self.assertIsNone(f.cohort_summary.complete_groups(source+' More participants were later added.'))
        self.assertIsNone(f.cohort_summary.complete_groups(source.replace('Among 14','Among 4')))
        self.assertFalse(f.cohort_summary.lists('The mean weight was significantly reduced and SD was unreported.'))
        s='mean height 164 cm, SD 6 cm; mean weight 63 kg, SD 4 kg'
        self.assertEqual(f.cohort_summary.lists(s)[0].display,'평균 신장 164 cm (SD = 6 cm), 평균 체중 63 kg (SD = 4 kg)')
        self.assertIn('말초 요골 이완기혈압',[x.target for x in f.spans('peripheral radial diastolic blood pressure')])

if __name__=='__main__':unittest.main()
