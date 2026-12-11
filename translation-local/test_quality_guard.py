import unittest
from types import SimpleNamespace
from unittest.mock import patch

from translate import measurement_list, preserves_source_literals, normalize_paper_terms, retry_clauses, study_arm_names, normalize_title, rejection_reason, restore_experimental_context, sentences, title_input, translate
from scientific_literals import compile_terms, protect_literals, restore_literals
from translate import model_input, timing_list, quantities, preserves_dose_subjects


class QualityGuardTests(unittest.TestCase):
    def test_korean_trial_group_counts_and_particles(self):
        from translate import number_tokens
        for source, target in [('both groups', '두 군에서'), ('two groups', '양 군은'),
                               ('three treatment groups', '세 치료군의'), ('four groups', '네 군 간'),
                               ('two independent groups', '두 개의 독립군')]:
            self.assertEqual(number_tokens(source), number_tokens(target))
        self.assertNotEqual(number_tokens('three groups'), number_tokens('두 군에서'))
        for text in ('두 군데', '한 군집', '측정한 군의', '양성군에서'):
            self.assertEqual(number_tokens(text), number_tokens(''))
        self.assertIsNone(rejection_reason('The values were measured in both groups.', '두 군에서 값을 측정하였다.'))
        self.assertEqual(rejection_reason('The values were measured in both groups.', '세 군에서 값을 측정하였다.'), 'number_changed')

    def test_outcome_order_accepts_adjectives_and_detects_swaps(self):
        text = 'The scores were obtained as secondary outcomes.'
        for order in ['이차', '이차적', '이차적인']:
            self.assertIsNone(rejection_reason(text, '점수는 ' + order + ' 결과로 얻어졌다.'))
        self.assertEqual(rejection_reason(text, '점수는 일차적 결과로 얻어졌다.'), 'number_changed')

    def test_parallel_percentages_exclude_model_ids_and_detect_swaps(self):
        source = 'The rates were 65.2% for ABC 4 and 72.5% for ABC 8.'
        good = '비율은 ABC 4의 경우 65.2%, ABC 8의 경우 72.5%였다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertIsNotNone(rejection_reason(source, good.replace('ABC 4', 'ABC X').replace('ABC 8', 'ABC 4').replace('ABC X', 'ABC 8')))
        self.assertEqual(quantities('5 and 8%'), quantities('5% 및 8%'))

    def test_numbered_labels_keep_their_own_rates_in_korean_parallel_lists(self):
        source = 'The rates were 65.2% for ABC 4, 72.5% for ABC 8 and 36% for SYS 2.'
        target = 'SYS 2, ABC 4 및 ABC 8의 비율은 각각 36%, 65.2%와 72.5%였다.'
        self.assertIsNone(rejection_reason(source, target))
        swapped = target.replace('36%, 65.2%', '65.2%, 36%')
        self.assertEqual(rejection_reason(source, swapped), 'scientific_context_missing')
        self.assertIsNotNone(rejection_reason(source, target.replace(' 및 ABC 8', '')))

    def test_attributive_clocks_and_dose_subjects(self):
        self.assertEqual(quantities('a 6-hour and a 25-minute infusion'), quantities('6시간과 25분 주입'))
        self.assertNotEqual(quantities('a 6-hour infusion'), quantities('6분 주입'))
        self.assertEqual(quantities('2-6 hours'), quantities('2 h to 6 h'))
        source = '7 mg/kg in mouse and 15 mg/kg in dog'
        self.assertTrue(preserves_dose_subjects(source, '개에게 15 mg/kg, 생쥐에게 7 mg/kg 투여했다.'))
        self.assertFalse(preserves_dose_subjects(source, '개에게 7 mg/kg, 생쥐에게 15 mg/kg 투여했다.'))

    def test_pdf_hyphen_bullet_is_normalized_only_between_words(self):
        self.assertEqual(model_input('Chemistry ⁃ Analytical Methods'), 'Chemistry - Analytical Methods')
        self.assertEqual(model_input('⁃ 15 mg'), '⁃ 15 mg')
        self.assertEqual(model_input('5 ⁃ 6'), '5 ⁃ 6')

    def test_recruitment_keeps_calendar_date_components_and_asa_grades(self):
        source = ('40 adults with ASA II ~ Ⅲ grade who had a prior procedure were recruited '
                  'between 12 March 2023 and 8 June 2024 at the study hospital.')
        prepared = model_input(source)
        self.assertIn('From 12 March 2023 to 8 June 2024,', prepared)
        self.assertIn('ASA grades II to III', prepared)
        self.assertTrue(prepared.endswith('They had a prior procedure.'))
        good = ('2023년 3월 12일부터 2024년 6월 8일까지 연구 병원에서 ASA II~III등급 성인 '
                '40명을 모집했습니다. 이전 시술을 받은 대상자입니다.')
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('3월 12일', '6월 12일').replace('6월 8일', '3월 8일')),
                         'number_changed')
        self.assertEqual(rejection_reason(source, good.replace('II~III', 'II~IV')), 'notation_changed')
        self.assertEqual(rejection_reason(source, good.replace('모집', '검토')), 'scientific_context_missing')


    def test_thresholds_keep_their_direction_measure_and_unit(self):
        source = 'With SBP ≥ 155 mmHg and DBP ≤ 72 mmHg, monitoring was repeated.'
        good = 'SBP 155 mmHg 이상이고 DBP 72 mmHg 이하이면 관찰을 반복했다.'
        self.assertIsNone(rejection_reason(source, good))
        for bad in [good.replace('이상', '초과'), good.replace('mmHg', 'mg'),
                    good.replace('SBP', 'TMP').replace('DBP', 'SBP').replace('TMP', 'DBP')]:
            self.assertIsNotNone(rejection_reason(source, bad))
        self.assertIsNotNone(rejection_reason('The readings were < 35% and > 70%.',
                                              '측정치는 > 35% 및 < 70%였다.'))

    def test_masked_dose_keeps_the_unchanged_fraction(self):
        for token in ('PXQ0003', 'QZX0007'):
            masked = f'PXQ0001 = PXQ0002 × the fraction of the {token} excreted unchanged'
            self.assertEqual(model_input(masked), f'PXQ0001 = PXQ0002 × the fraction of {token} that is excreted in unchanged form')
        negated = 'the fraction of the PXQ0003 not excreted unchanged'
        self.assertEqual(model_input(negated), negated)

    def test_verbal_product_and_speed_qualifier(self):
        definition = 'Hepatic clearance is the fraction of tracer recovered multiplied by the total clearance.'
        self.assertEqual(model_input(definition), 'Hepatic clearance = total clearance × the fraction of tracer recovered.')
        negative = definition.replace('recovered multiplied', 'recovered not multiplied')
        self.assertEqual(model_input(negative), negative)
        quantity = 'Drug input into the bloodstream was 20 mg.'
        self.assertEqual(model_input(quantity), quantity)
        rate = 'Drug input into the bloodstream, however slow, was recorded.'
        self.assertIn('rate at which the drug enters the bloodstream', model_input(rate))

    def test_systemic_plasma_is_not_a_tissue_measurement(self):
        source = 'We measured systemic plasma levels before dosing.'
        self.assertEqual(rejection_reason(source, '투여 전에 조직 혈장 수준을 측정했다.'), 'scientific_context_missing')
        self.assertIsNone(rejection_reason(source, '투여 전에 전신 혈장 농도를 측정했다.'))
        self.assertIsNone(rejection_reason('We measured tissue levels and systemic plasma levels.',
                                          '조직 혈장 수준과 전신 혈장 농도를 측정했다.'))

    def test_figure_number_repair_requires_unique_source_number(self):
        self.assertEqual(normalize_paper_terms('Shown in Figure 9.', '숫자 9.에서 볼 수 있다.'), '그림 9에서 볼 수 있다.')
        self.assertEqual(normalize_paper_terms('Figure 9 has 9 points.', '그림 9에는 숫자 9가 표시된다.'),
                         '그림 9에는 숫자 9가 표시된다.')

    def test_equal_number_counts_do_not_validate_swapped_comparison_values(self):
        source = 'AX showed a higher effect than BX on the marker, with a ratio of 2.4 versus 1.7 for BX.'
        correct = 'AX는 BX보다 효과가 컸으며 AX의 경우 2.4, BX의 경우 1.7이었다.'
        swapped = 'AX는 BX보다 효과가 컸으며 AX의 경우 1.7, BX의 경우 2.4였다.'
        self.assertIsNone(rejection_reason(source, correct))
        self.assertEqual(rejection_reason(source, swapped), 'scientific_context_missing')

    def test_inhibitor_contrast_requires_both_conditions(self):
        source = 'The model predicted exposure with and without ABC inhibitors.'
        self.assertEqual(rejection_reason(source, '모델은 ABC 억제제가 있는 조건에서 노출을 예측했다.'),
                         'scientific_context_missing')
        self.assertIsNone(rejection_reason(source, '모델은 ABC 억제제가 있는 조건과 없는 조건에서 노출을 예측했다.'))

    def test_figure_reference_number_is_not_a_conjoined_percentage(self):
        source = 'As shown in Figures 3B, D and Table 5, 42.5% of cases fell in the expected interval.'
        target = '그림 3B, D와 표 5에서 보듯 증례의 42.5%가 예상 구간에 속했습니다.'
        self.assertIsNone(rejection_reason(source, target))
        self.assertFalse(preserves_source_literals(source, target.replace('42.5%', '')))
        self.assertEqual(protect_literals(source)[1][:2], ['Figures 3B, D', 'Table 5'])

    def test_fractional_percentile_and_korean_word_boundary(self):
        self.assertIsNone(rejection_reason(
            'The 2.5th and 97.5th percentiles were calculated for at least one type of outcome.',
            '적어도 한 가지 유형의 결과에 대해 개입 전 2.5번째 및 97.5번째 백분위수를 계산했습니다.'))
        self.assertIsNone(rejection_reason('One type of intervention was used.', '한 가지 유형의 개입을 사용했습니다.'))
        self.assertIsNone(rejection_reason('The patients chose an intervention.', '환자가 선택한 개입을 사용했습니다.'))

    def test_inline_assignment_retains_the_complete_product(self):
        source = 'Use the expression R_{i} = Rbase · (1 − B), where B is the correction.'
        correct = '보정값 B를 쓰는 식 R_{i} = Rbase · (1 − B)을 사용했습니다.'
        broken = correct.replace('· (1 − B)', '(1 − B)')
        self.assertIsNone(rejection_reason(source, correct))
        self.assertEqual(rejection_reason(source, broken), 'notation_changed')
        self.assertFalse(preserves_source_literals(source, broken))

    def test_model_fit_correction_does_not_replace_the_selection_criteria(self):
        source = 'Covariates that improved model fit were retained based on the Bayesian information criterion.'
        target = '개선된 모델 적합성은 베이즈 정보 기준에 따라 유지되었습니다.'
        self.assertEqual(normalize_paper_terms(source, target),
                         '모델 적합도를 높인 공변량은 베이즈 정보 기준에 따라 유지되었습니다.')

    def test_measurement_list_preserves_associations_and_order(self):
        source = ('Two regimens were assessed: a. 120 mg LD + 40 mg every 4 h; '
                  'b. 90 mg LD + 30 mg every 15 min.')
        heading, values = measurement_list(source)
        self.assertEqual(heading, 'Two regimens were assessed')
        self.assertEqual(values, 'a. 120 mg LD + 40 mg (4시간 간격); b. 90 mg LD + 30 mg (15분 간격).')
        self.assertIsNone(measurement_list(source.replace('30 mg every', 'a reduced amount every')))
        self.assertIsNone(rejection_reason(source, '두 요법을 평가했습니다: ' + values))

    def test_timing_list_retries_each_event_with_its_own_time_and_label(self):
        source = ('The signal was recorded before calibration (T0), 2 min after heating and before mixing (T1), '
                  'and 7 min before cooling (T2).')
        outputs = {
            'The signal was recorded at the following time points.': '신호를 다음 시점에 기록했습니다.',
            'calibration': '교정',
            'heating': '가열',
            'mixing': '혼합',
            'cooling': '냉각',
        }
        tokenizer = SimpleNamespace(encode=lambda text: [text], id_to_piece=lambda text: text,
                                    decode=lambda tokens: tokens[0])
        engine = SimpleNamespace(translate_batch=lambda rows, **_: [
            SimpleNamespace(hypotheses=[[outputs.get(row[0], '신호를 교정 전에 기록했습니다.')]])
            for row in rows
        ])
        with patch('translate.model', return_value=(tokenizer, tokenizer, engine)):
            result = translate([{'id': 'paragraph-1', 'text': source}])
        self.assertEqual(result['issues'], [])
        self.assertEqual(result['translations'][0]['translation'],
                         '신호를 다음 시점에 기록했습니다: 교정 전(T0); 가열 2분 후 및 혼합 전(T1); 냉각 7분 전(T2).')
        self.assertIsNone(timing_list(source.replace('(T2)', '(T1)')))
        self.assertIsNone(timing_list(source.replace('before cooling', 'before cooling, pending approval')))

    def test_sentence_boundary_can_precede_a_sample_size_but_not_a_decimal_or_abbreviation(self):
        source = 'See Fig. 2 for details. 825 adults were recruited. The mean was 2.5 minutes.'
        self.assertEqual(sentences(source), [
            'See Fig. 2 for details.', '825 adults were recruited.', 'The mean was 2.5 minutes.',
        ])

    def test_allocation_ratio_is_atomic_and_ordered(self):
        source = 'The trial allocated participants in a 1:2:3 ratio, with calls of ≤15 min.'
        good = '시험에서 참가자는 1 : 2 : 3 비율로 배정됐고 통화는 ≤15분이었습니다.'
        self.assertEqual(protect_literals(source)[1], ['1:2:3', '≤15 min'])
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('1 : 2 : 3', '1 : 3 : 2')), 'notation_changed')
        self.assertEqual(rejection_reason(source, good.replace('≤15', '≥15')), 'notation_changed')

    def test_hyphenated_followup_duration_is_counted(self):
        source = 'Twelve-week assessments were completed by 695 participants (84.2%).'
        target = '12주 평가를 참가자 695명(84.2%)이 완료했습니다.'
        self.assertIsNone(rejection_reason(source, target))
        self.assertEqual(rejection_reason(source, target.replace('12주', '15주')), 'number_changed')

    def test_roman_label_parts_keep_their_order_and_values(self):
        text = 'Adults were allocated to: (i) control (n = 21); or (ii) treatment (n = 24).'
        parts, template = retry_clauses(text)
        self.assertEqual(parts, ['Adults were allocated to the following groups',
                                 'control', 'treatment'])
        self.assertEqual(template.format('배정', '대조군', '치료군'),
                         '배정: (i) 대조군 (n = 21); (ii) 치료군 (n = 24)')
        reversed_sizes = '성인을 배정했습니다: (i) 대조군 (n = 24); (ii) 치료군 (n = 21).'
        self.assertEqual(rejection_reason(text, reversed_sizes), 'number_changed')

    def test_written_minutes_and_study_population_remain_validated(self):
        src = 'Older adults with frailty spent three minutes per week in moderate-vigorous physical activity.'
        good = '노쇠한 고령자는 중·고강도 신체 활동을 주당 3분 했습니다.'
        self.assertIsNone(rejection_reason(src, good))
        self.assertEqual(rejection_reason(src, good.replace('3분', '4분')), 'quantity_or_unit_changed')
        self.assertEqual(rejection_reason(src, good.replace('중·고강도 ', '')), 'scientific_context_missing')
        self.assertEqual(rejection_reason(src, good.replace('노쇠한 ', '')), 'scientific_context_missing')

    def test_clinical_arm_disambiguation_leaves_anatomy_and_machinery_alone(self):
        checks = [
            ('The treatment arm reported left arm pain.', 'The treatment group reported left arm pain.'),
            ('In prespecified analysis, the self-directed arm was compared with control.',
             'In prespecified analysis, the self-directed group was compared with the control group.'),
            ('Participants raised an arm during assessment.', 'Participants raised an arm during assessment.'),
            ('Patients were injected in the arm.', 'Patients were injected in the arm.'),
            ('The robotic arm moved and the control arm vibrated.',
             'The robotic arm moved and the control arm vibrated.'),
            ('A three-arm randomized trial was conducted.', 'A three-group randomized trial was conducted.'),
        ]
        for source, expected in checks:
            with self.subTest(source=source):
                self.assertEqual(study_arm_names(source, source), expected)

    def test_prevention_levels_are_labels_and_numerical_ages_are_still_checked(self):
        source = 'Evidence for primary prevention in people aged ≥75 years remains inconclusive.'
        good = '≥75 years인 사람의 1차 예방 근거는 불확실합니다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertIsNone(rejection_reason(source, good.replace('1차', '일차')))
        self.assertEqual(rejection_reason(source, good.replace('1차', '2차')), 'number_changed')
        self.assertEqual(rejection_reason(source, good.replace('75', '85')), 'number_changed')

    def test_written_counts_in_dual_qk_match_korean_counts(self):
        cases = [
            ('Realizing both benefits requires accurate quantization.', '두 가지 이점을 실현하려면 정확한 양자화가 필요합니다.'),
            ('Four models across five generative benchmarks reached 40% sparsity.', '5개 생성 벤치마크에서 4개 모델이 40% 희소성에 도달했습니다.'),
            ('We use the eigenvectors of query second moments.', '쿼리의 두 번째 모멘트의 고유벡터를 사용합니다.'),
        ]
        for source, target in cases:
            with self.subTest(source=source):
                self.assertIsNone(rejection_reason(source, target))
        self.assertEqual(rejection_reason(cases[1][0], cases[1][1].replace('5개', '6개')), 'number_changed')
        self.assertEqual(rejection_reason(cases[2][0], cases[2][1].replace('두 번째', '세 번째')), 'number_changed')

    def test_inline_math_marker_must_survive_the_translation(self):
        source = 'With PXM0001, keys are multiplied by PXM0002.'
        target = '조건 PXM0001에서 키에 PXM0002를 곱합니다.'
        self.assertEqual(protect_literals(source)[1], ['PXM0001', 'PXM0002'])
        self.assertIsNone(rejection_reason(source, target))
        self.assertEqual(rejection_reason(source, target.replace('PXM0002', 'PXM0001')), 'notation_changed')

    def test_comparisons_keep_the_operator_and_ratio(self):
        source = 'Required parallelism scales as N plane ≥ 𝐵𝑡 R / P.'
        good = '필요한 병렬성은 N plane ≥ 𝐵𝑡 R / P로 결정됩니다.'
        self.assertEqual(protect_literals(source)[1], ['N plane ≥ 𝐵𝑡 R / P'])
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('≥', '-')), 'notation_changed')
        self.assertEqual(rejection_reason(source, good.replace('𝐵𝑡 R', '𝐶𝑡 R')), 'notation_changed')
        self.assertEqual(rejection_reason('The limit is x ≥ a.', '한계는 x - a입니다.'), 'notation_changed')

    def test_complexity_exponents_stay_in_the_expression(self):
        source = 'The recomputation has complexity O(L² d + 𝐿𝑑²).'
        target = '재계산의 복잡도는 O(L² d + 𝐿𝑑²)입니다.'
        self.assertEqual(protect_literals(source)[1], ['O(L² d + 𝐿𝑑²)'])
        self.assertIsNone(rejection_reason(source, target))
        self.assertEqual(rejection_reason(source, target.replace('L²', 'L')), 'notation_changed')

    def test_counted_architecture_terms_keep_their_actual_values(self):
        cases = [
            ('It introduces four architectural challenges: (1) Area overhead.',
             '네 가지 아키텍처 과제가 있다. (1) 면적 오버헤드.'),
            ('QLC has four logical page types [7].', 'QLC에는 네 가지 논리 페이지 유형이 있습니다 [7].'),
            ('We use two existing programming techniques: Two-Step Programming (TSP) is one option.',
             '기존 프로그래밍 기술 2개를 사용한다. 2단계 프로그래밍(TSP)은 한 가지 선택지다.'),
        ]
        for source, target in cases:
            with self.subTest(source=source):
                self.assertIsNone(rejection_reason(source, target))
        self.assertEqual(rejection_reason(cases[1][0], cases[1][1].replace('네 가지', '세 가지')), 'number_changed')

    def test_reader_shows_rejected_candidate_without_treating_it_as_verified(self):
        source = SimpleNamespace(encode=lambda text: [text])
        target = SimpleNamespace(id_to_piece=lambda text: text, decode=lambda tokens: tokens[0])
        wrong = '장치에는 2개의 칩이 있습니다.'
        engine = SimpleNamespace(translate_batch=lambda rows, **_: [SimpleNamespace(hypotheses=[[wrong]]) for _ in rows])
        blocks = [{'id': 'paragraph-1', 'text': 'The device contains 6 chips.'}]
        with patch('translate.model', return_value=(source, target, engine)):
            strict = translate(blocks)
            reader = translate(blocks, include_drafts=True)
        self.assertEqual(strict['skipped'], ['paragraph-1'])
        self.assertEqual(strict['translations'], [])
        self.assertEqual(reader['partial'], ['paragraph-1'])
        self.assertEqual(reader['translations'][0]['translation'], wrong)
        self.assertEqual(reader['drafts'][0]['sentences'][0]['candidate'], wrong)
        self.assertEqual(reader['issues'][0]['reason'], 'number_changed')

    def test_orders_of_magnitude_and_token_counts_preserve_values(self):
        source = 'At a 100K-token context length, latency was three orders of magnitude higher.'
        correct = '100K 토큰 문맥에서 지연 시간이 1,000배 길었다.'
        self.assertIsNone(rejection_reason(source, correct))
        self.assertIsNone(rejection_reason(source, correct.replace('100K', '100,000').replace('1,000배', '1000배')))
        self.assertEqual(rejection_reason(source, correct.replace('1,000배', '3배')), 'number_changed')
        self.assertEqual(rejection_reason(source, correct.replace('100K', '10K')), 'number_changed')
        self.assertEqual(rejection_reason(source, correct.replace('100K 토큰', '긴')), 'number_changed')

    def test_links_and_inline_relations_survive_translation(self):
        source = 'See https://pk-db.com/api/. The relation fu x C ≪ K_{m} is required.'
        text, values = protect_literals(source)
        self.assertEqual(values, ['https://pk-db.com/api/', 'fu x C ≪ K_{m}'])
        self.assertEqual(restore_literals(text, values), source)
        good = 'https://pk-db.com/api/를 참조한다. fu x C ≪ K_{m} 관계가 필요하다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('≪', '−')), 'notation_changed')
        self.assertEqual(rejection_reason(source, good.replace('/api/', '/docs/')), 'notation_changed')
        ratio = 'The ratio V_{max,T} / K_{m,T} = CL_{u,int,T} applies.'
        self.assertIsNone(rejection_reason(ratio, '관계 V_{max,T}/K_{m,T}=CL_{u,int,T}이 성립한다.'))
        self.assertEqual(rejection_reason(ratio, 'V_{max,T}와 K_{m,T}, CL_{u,int,T} 관계가 성립한다.'), 'notation_changed')

    def test_types_of_objects_are_counted_in_both_languages(self):
        source = 'The membrane has two types of pores.'
        self.assertIsNone(rejection_reason(source, '막에는 두 가지 유형의 기공이 있다.'))
        self.assertEqual(rejection_reason(source, '막에는 세 가지 유형의 기공이 있다.'), 'number_changed')

    def test_written_counts_match_korean_counts_but_reject_changed_values(self):
        cases = [
            ('The following four different options are described.', '다음 네 가지 옵션을 설명한다.'),
            ('One way to quantify clearance is to study tissue expression.', '청소율을 정량화하는 한 가지 방법은 조직 발현을 조사하는 것이다.'),
            ('The second main clearance route is renal secretion.', '두 번째 주요 청소율 경로는 신장 분비이다.'),
            ('Only a single parameter is needed.', '단일 파라미터만 필요하다.'),
            ('A second curator checks the data.', '두 번째 검토자가 자료를 확인한다.'),
            ('It is reported in two independent measurements.', '두 가지 독립 측정에서 보고됐다.'),
            ('We used fewer than five parameters.', '5개 미만의 모수를 사용했다.'),
            ('The first-pass organs were described.', '초회 통과 장기를 기술했다.'),
            ('For the first time, we used the database.', '처음으로 데이터베이스를 사용했다.'),
        ]
        for source, translation in cases:
            with self.subTest(source=source):
                self.assertIsNone(rejection_reason(source, translation))
        self.assertEqual(rejection_reason(cases[0][0], '다음 세 가지 옵션을 설명한다.'), 'number_changed')
        self.assertEqual(rejection_reason(cases[6][0], '6개 미만의 모수를 사용했다.'), 'number_changed')

    def test_pk_labels_are_protected_without_sending_their_symbols_to_the_model(self):
        source = 'The area (AUC ∞), time ( t max), and volume ( V d) were estimated.'
        text, values = protect_literals(source)
        self.assertEqual(values, ['(AUC ∞)', '( t max)', '( V d)'])
        self.assertEqual(restore_literals(text, values), source)
        self.assertIsNone(rejection_reason(source, '면적(AUC∞), 시간(tmax), 부피(Vd)를 추정했다.'))
        self.assertEqual(rejection_reason(source, '면적(AUCend), 시간(tmax), 부피(Vd)를 추정했다.'), 'notation_changed')

    def test_number_check_distinguishes_research_count_from_both_x_and_y(self):
        self.assertIsNone(rejection_reason('Nine top-performing isolates were identified.', '상위 균주 9개를 확인했다.'))
        self.assertEqual(rejection_reason('Nine top-performing isolates were identified.', '상위 균주 8개를 확인했다.'), 'number_changed')
        self.assertIsNone(rejection_reason('Both engineering strategies were evaluated.', '두 공학 전략을 모두 평가했다.'))
        self.assertIsNone(rejection_reason('It includes both a target-specific marker and a control.',
                                          '표적 특이적 지표와 대조군을 모두 포함한다.'))

    def test_strain_notation_is_validated_and_protected_as_a_unit(self):
        source = 'Cells of ST15216 ↓ and ST15217 Δ were analyzed.'
        self.assertIsNone(rejection_reason(source, 'ST15216 ↓와 ST15217 Δ의 세포를 분석했다.'))
        self.assertEqual(rejection_reason(source, 'ST15216과 ST15217의 세포를 분석했다.'), 'notation_changed')
        text, values = protect_literals(source)
        self.assertEqual(values, ['ST15216 ↓', 'ST15217 Δ'])
        self.assertEqual(restore_literals(text, values), source)
        self.assertEqual(normalize_paper_terms(source, 'ST15216 ⁇와 ST15217 ⁇의 세포를 분석했다.'),
                         'ST15216 ↓와 ST15217 Δ의 세포를 분석했다.')

    def test_figure_panel_is_not_an_added_number_and_cannot_change(self):
        source = 'The workflow appears in Figure 2a.'
        self.assertIsNone(rejection_reason(source, '작업 흐름은 그림 2 a에 제시된다.'))
        self.assertEqual(rejection_reason(source, '작업 흐름은 그림 2b에 제시된다.'), 'reference_identifier_changed')

    def test_biological_aliases_require_matching_context(self):
        self.assertEqual(normalize_paper_terms('The vacuolar fragmentation was observed.', '백혈구 분열이 관찰되었다.'),
                         '액포 단편화가 관찰되었다.')
        self.assertEqual(normalize_paper_terms('Leukocyte count increased.', '백혈구 수가 증가했다.'),
                         '백혈구 수가 증가했다.')
        self.assertEqual(normalize_paper_terms('The promoter library contains plasmids.', '발기인 도서관에는 플라스미드가 있다.'),
                         '프로모터 라이브러리에는 플라스미드가 있다.')

    def test_one_pot_is_a_method_qualifier_not_an_added_count(self):
        source = 'Nanopore sequencing confirmed the result after one-pot Golden Gate assembly.'
        raw = '1 남비 황금 문 집합 이후에 Nanopore 연속으로 결과를 확인했다.'
        corrected = normalize_paper_terms(source, raw)
        self.assertEqual(corrected, '단일 반응 골든 게이트 조립 이후에 나노포어 시퀀싱으로 결과를 확인했다.')
        self.assertIsNone(rejection_reason(source, corrected))
    def test_mixed_translation_cannot_hide_copied_english_prose(self):
        source = 'The study was completed in the lab and the findings were confirmed.'
        hidden = '연구 결과는 다음과 같다: ' + source
        self.assertEqual(rejection_reason(source, hidden), 'copied_source_prose')
        self.assertIsNone(rejection_reason(source, '연구를 실험실에서 완료하고 결과를 확인했다.'))

    def test_copied_prose_guard_allows_explicit_english_term(self):
        term = 'Guidelines for the assessment of risk in research'
        self.assertIsNone(rejection_reason(term, term + '을 사용했습니다.', keep_terms=compile_terms([term])))

    def test_statistical_comparison_preserves_operator_and_mean_count(self):
        source = 'Differences between two means were significant at p < 0.05.'
        translated = '두 평균의 차이는 p < 0.05에서 통계적으로 유의했습니다.'
        self.assertIsNone(rejection_reason(source, translated))
        self.assertEqual(rejection_reason(source, translated.replace('<', '>')), 'quantity_or_unit_changed')
        self.assertEqual(rejection_reason(source, translated.replace('두 평균', '세 평균')), 'number_changed')

    def test_mean_standard_deviation_keeps_plus_minus(self):
        source = 'Data are expressed as mean ± standard deviation.'
        self.assertIsNone(rejection_reason(source, '자료를 평균 ± 표준편차로 표시합니다.'))
        self.assertEqual(rejection_reason(source, '자료를 평균과 표준편차로 표시합니다.'), 'quantity_or_unit_changed')

    def test_dimension_count_survives_pdf_word_wrap(self):
        self.assertIsNone(rejection_reason(
            'A two- dimensional profile likelihood is computed.', '2차원 프로파일 우도를 계산합니다.'))

    def test_inline_formula_slots_require_exact_multiplicity(self):
        source = 'We compared PXM0001 and PXM0002.'
        self.assertIsNone(rejection_reason(source, 'PXM0001과 PXM0002를 비교합니다.'))
        self.assertEqual(rejection_reason(source, 'PXM0001을 PXM0001과 비교합니다.'), 'notation_changed')
        self.assertEqual(rejection_reason(source, 'PXM0002를 비교합니다.'), 'notation_changed')

    def test_numbered_product_does_not_supply_a_fictitious_dose(self):
        source = 'For TLD-1, 86.4 μ L of formulation was diluted with 2.91 mL.'
        good = 'TLD-1의 경우 제형 86.4 μL을 2.91 mL로 희석했다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('86.4', '84.6')), 'quantity_or_unit_changed')
        self.assertEqual(rejection_reason(source, good.replace('TLD-1', 'TLD-2')), 'identifier_changed')

    def test_area_unit_product_cannot_disappear(self):
        source = 'The reported dose was 40 mg • m².'
        self.assertIsNone(rejection_reason(source, '보고된 용량은 40 mg·m²였다.'))
        self.assertEqual(rejection_reason(source, '보고된 용량은 40 mg이었다.'), 'quantity_or_unit_changed')
        self.assertEqual(protect_literals(source)[1], ['40 mg • m²'])

    def test_written_counts_keep_their_meaning(self):
        self.assertIsNone(rejection_reason('Each study was performed in triplicate.', '각 연구를 3회 반복했다.'))
        self.assertEqual(rejection_reason('Each study was performed in sextuplicate.', '각 연구를 3회 반복했다.'), 'number_changed')
        self.assertIsNone(rejection_reason('Over the past two decades, research improved.', '지난 20년 동안 연구가 개선되었다.'))

    def test_numbered_steps_and_clinical_parameter_counts(self):
        text = '6.1. Divide the vector into quantiles. Use seven kinetic parameters.'
        self.assertEqual(sentences(text), ['6.1. Divide the vector into quantiles.', 'Use seven kinetic parameters.'])
        source = 'Table 1 shows estimates from both methods and seven kinetic parameters.'
        good = '표 1은 두 방법과 7개 동역학 매개변수의 추정치를 보여줍니다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('두 방법', '세 방법')), 'number_changed')

    def test_count_before_modified_structure_and_module(self):
        source = 'Two complex polymer backbone structures were detected.'
        good = '복잡한 고분자 골격 구조 두 개를 검출했다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('두 개', '세 개')), 'number_changed')
        self.assertIsNone(rejection_reason('A second module was evaluated.', '두 번째 모듈을 평가했다.'))
        self.assertEqual(rejection_reason('A second module was evaluated.', '세 번째 모듈을 평가했다.'), 'number_changed')

    def test_glycan_prefix_must_survive_translation_and_retry(self):
        source = 'The sample contained β -glucomannan and β-glucan.'
        good = '시료에는 베타-글루코만난과 β-glucan이 포함되었다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, good.replace('베타', '알파')), 'chemical_name_changed')
        protected, values = protect_literals(source)
        self.assertEqual(values, ['β -glucomannan', 'β-glucan'])
        self.assertEqual(restore_literals(protected, values), source)

    def test_attached_citation_range_stays_with_the_preceding_sentence(self):
        self.assertEqual(
            sentences('The material was analyzed.[11–13] The results were consistent.'),
            ['The material was analyzed.[11–13]', 'The results were consistent.'],
        )

    def test_math_and_author_year_citations_round_trip(self):
        original = 'The variance of y_{i} − y∗ is shown in Figure 1 (Giacomini and Sugiyama, 2005; Shitara et al., 2006a).'
        protected, values = protect_literals(original)
        self.assertEqual(values, ['y_{i} − y∗', 'Figure 1', '(Giacomini and Sugiyama, 2005; Shitara et al., 2006a)'])
        self.assertEqual(restore_literals(protected, values), original)
        source = 'We estimated the variance of y_{i} − y∗.'
        self.assertEqual(rejection_reason(source, 'y_{i}의 분산을 추정했습니다.'), 'notation_changed')

    def test_written_patient_count_and_negative_logp(self):
        self.assertIsNone(rejection_reason('Thirty-six pediatric patients were enrolled.', '소아 환자 36명이 등록됐다.'))
        self.assertEqual(rejection_reason('Thirty-six patients were enrolled.', '환자 6명이 등록됐다.'), 'number_changed')
        self.assertIsNone(rejection_reason('Its logP is −1.43.', 'logP는 -1.43이다.'))
        self.assertEqual(rejection_reason('Its logP is −1.43.', 'logP는 1.43이다.'), 'quantity_or_unit_changed')

    def test_layout_dimensions_and_title_line_counts(self):
        self.assertIsNone(rejection_reason('We optimize along two dimensions.', '두 가지 차원에서 최적화합니다.'))
        self.assertIsNone(rejection_reason('It is a two-dimensional problem.', '2차원 문제입니다.'))
        self.assertEqual(rejection_reason('It is a two-dimensional problem.', '3차원 문제입니다.'), 'number_changed')
        self.assertIsNone(rejection_reason('The title is a single-line title.', '한 줄 제목입니다.'))
        self.assertIsNone(rejection_reason('It uses a one-line title.', '단일 행 제목을 사용합니다.'))
        self.assertEqual(rejection_reason('It uses a one-line title.', '두 줄 제목을 사용합니다.'), 'number_changed')

    def test_numbered_citations_do_not_merge_complete_sentences(self):
        text = 'The groups received the drug. [9] The results were recorded in Fig. 3. [10–12] This was repeated.'
        self.assertEqual(sentences(text), [
            'The groups received the drug.',
            '[9] The results were recorded in Fig. 3.',
            '[10–12] This was repeated.',
        ])

    def test_pharmacokinetic_false_friends(self):
        source = 'Systemic clearance after administration reflects plasma protein binding.'
        raw = '행정 후 조직적인 정리는 플라스마 단백질 의무적인 비율을 반영한다.'
        self.assertEqual(normalize_paper_terms(source, raw),
                         '투여 후 전신 청소율은 혈장 단백질 결합률을 반영한다.')

    def test_korean_time_units_match_the_source_measurement(self):
        source = 'The concentration was measured after 30 min and again after 24 h.'
        self.assertIsNone(rejection_reason(source, '30분 후와 24시간 후에 농도를 측정했다.'))
        self.assertEqual(rejection_reason(source, '30시간 후와 24분 후에 농도를 측정했다.'),
                         'quantity_or_unit_changed')
        self.assertIsNone(rejection_reason('A 2-compartment model was fitted.', '2 분할 모델을 적합했다.'))

    def test_counts_remain_intact_in_parameter_descriptions(self):
        source = 'Two of the parameters presented in Table 2 were estimated.'
        self.assertIsNone(rejection_reason(source, '표 2에 제시된 두 매개변수를 추정했다.'))
        self.assertEqual(rejection_reason(source, '표 2에 제시된 세 매개변수를 추정했다.'), 'number_changed')

    def test_micro_unit(self):
        source = 'Use 50 µL of 2 N HCl.'
        self.assertIsNone(rejection_reason(source, '2 N HCl 50 μl를 사용했다.'))
        self.assertEqual(rejection_reason(source, '2 N HCl 50 mL를 사용했다.'), 'quantity_or_unit_changed')

    def test_identifier_with_same_number_tokens(self):
        source = 'Use reference R-122798 and compare with 12798.'
        self.assertEqual(rejection_reason(source, '표준 R-12798을 122798과 비교한다.'), 'identifier_changed')
        self.assertIsNone(rejection_reason(source, '표준 R‑122798을 12798과 비교한다.'))

    def test_equal_numbers_but_swapped_routes(self):
        source = 'Dose 10 mg/kg intravenously or 20 mg/kg intraduodenally.'
        good = '20 mg/kg을 십이지장으로 또는 10 mg/kg을 정맥으로 투여했다.'
        swapped = '20 mg/kg을 정맥으로 또는 10 mg/kg을 십이지장으로 투여했다.'
        unclear = '정맥과 십이지장으로 10 mg/kg 및 20 mg/kg을 투여했다.'
        self.assertIsNone(rejection_reason(source, good))
        self.assertEqual(rejection_reason(source, swapped), 'dose_route_changed_or_unclear')
        self.assertEqual(rejection_reason(source, unclear), 'dose_route_changed_or_unclear')

    def test_swapped_units(self):
        self.assertEqual(rejection_reason('Mix 5 mg and 10 mL.', '10 mg과 5 mL를 섞는다.'), 'quantity_or_unit_changed')

    def test_scientific_exponent(self):
        source = 'The number was 1.2 × 10⁵.'
        self.assertIsNone(rejection_reason(source, '수는 1.2 × 10^5이었다.'))
        self.assertEqual(rejection_reason(source, '수는 1.2 × 10⁶이었다.'), 'number_changed')

    def test_rate_exponent_and_parameter_subscript(self):
        source = 'The value σ_{lymph} was compared to 9 × 10⁻³ h⁻¹.'
        self.assertIsNone(rejection_reason(source, 'σ_{lymph}값을 9 × 10^-3 h^-1과 비교했다.'))
        self.assertEqual(rejection_reason(source, 'σ_{lymph}값을 9 × 10^-3 s^-1과 비교했다.'), 'quantity_or_unit_changed')
        self.assertEqual(rejection_reason(source, 'σ값을 9 × 10^-3 h^-1과 비교했다.'), 'notation_changed')
        _, values = protect_literals('9 × 10⁻³ h⁻¹ and 2.16 × 10⁻⁸ mL/h/cell')
        self.assertEqual(values, ['9 × 10⁻³ h⁻¹', '2.16 × 10⁻⁸ mL/h/cell'])
        self.assertIsNone(rejection_reason('The sample contained 1 × 10⁷ cells.', '시료에는 1 × 10⁷개의 세포가 포함됐다.'))

    def test_cardinal_with_multiple_model_modifiers(self):
        source = 'Eight different adult PopPK models were simulated.'
        self.assertIsNone(rejection_reason(source, '서로 다른 성인 PopPK 모델 8개를 시뮬레이션했습니다.'))
        self.assertEqual(rejection_reason(source, '서로 다른 성인 PopPK 모델 9개를 시뮬레이션했습니다.'),
                         'number_changed')
        self.assertIsNone(rejection_reason('In the first optimization step, results were checked.',
                                           '1차 최적화 단계에서 결과를 확인했습니다.'))
        self.assertIsNone(rejection_reason('Once again, results were checked.', '다시 한번 결과를 확인했습니다.'))

    def test_study_count_used_without_a_modifier(self):
        source = 'Only three studies reported heart rate.'
        self.assertIsNone(rejection_reason(source, '3개의 연구만 심박수를 보고했습니다.'))
        self.assertEqual(rejection_reason(source, '2개의 연구만 심박수를 보고했습니다.'),
                         'number_changed')

    def test_inverse_time_keeps_its_quantity(self):
        source = 'The rate was 0.35 min⁻¹ and the duration was 0.75 min.'
        self.assertIsNone(rejection_reason(source, '속도는 0.35 min^-1이며 지속 시간은 0.75분입니다.'))
        self.assertEqual(rejection_reason(source, '속도는 0.75 min⁻¹이며 지속 시간은 0.35분입니다.'),
                         'quantity_or_unit_changed')

    def test_abstract_counts_written_as_words(self):
        self.assertIsNone(rejection_reason('The model used four doses.', '모델은 4회 투여를 사용했다.'))
        self.assertIsNone(rejection_reason('The error was within threefold.', '오차는 3배 이내였다.'))
        self.assertEqual(rejection_reason('The error was within threefold.', '오차는 4배 이내였다.'), 'number_changed')

    def test_title_and_pharmacokinetic_glossary(self):
        self.assertEqual(title_input('A PBPK model of Doxil to simultaneously predict tissue concentrations'),
                         'A PBPK model for the simultaneous prediction of tissue concentrations, using Doxil.')
        self.assertEqual(normalize_paper_terms('doxorubicin solution', 'doxorubicin 해결책'), '독소루비신 용액')

    def test_structured_abstract_numerals(self):
        self.assertIsNone(rejection_reason('Performance was observed in both models within 30 min.',
                                           '두 모델 모두에서 30분 이내에 성능을 관찰했다.'))
        self.assertEqual(rejection_reason('Performance was observed in both models within 30 min.',
                                           '두 모델 모두에서 30시간 이내에 성능을 관찰했다.'), 'quantity_or_unit_changed')
        self.assertEqual(rejection_reason('TLD-1 was compared with 2 formulations.',
                                           'TLD-2를 1개 제형과 비교했다.'), 'identifier_changed')

    def test_experimental_context_recovery_requires_all_markers(self):
        text = 'In vitro-in vivo correlation and in vitro release.'
        self.assertEqual(restore_experimental_context(text, 'IVT901-IVV902 상관관계와 IVT901 방출.'),
                         '체외–생체 내 상관관계와 체외 방출.')
        self.assertIsNone(restore_experimental_context(text, 'IVT901-IVV902 상관관계와 방출.'))

    def test_title_keeps_company_name_and_uses_nominal_ending(self):
        self.assertEqual(normalize_title('Sun Pharma models predict exposure',
                                         '일요일 Pharma 모델을 사용 하 여 노출을 예측합니다.'), 'Sun Pharma 모델을 이용한 노출을 예측')

    def test_literal_retry_keeps_measurement_together(self):
        document = 'The result was 0.52 ± 0.35 mg/L and the dose was 175 mg/m².'
        _, values = protect_literals(document)
        self.assertEqual(values, ['0.52 ± 0.35 mg/L', '175 mg/m²'])
        self.assertEqual(restore_literals('용량은 PXQ0002, 결과는 PXQ0001이었다.', values),
                         '용량은 175 mg/m², 결과는 0.52 ± 0.35 mg/L이었다.')
        self.assertIsNone(restore_literals('PXQ0001만 남았다.', values))
        self.assertEqual(rejection_reason('A dose of 175 mg/m² was given.', '175 mg/m를 투여했다.'), 'quantity_or_unit_changed')

    def test_equivalent_dose_list_written_counts_and_notation(self):
        original = 'The doses were 225, 175, and 135 mg/m².'
        self.assertIsNone(rejection_reason(original, '용량은 225 mg/m^2, 175 mg/m^2, 135 mg/m^2였다.'))
        self.assertEqual(rejection_reason(original, '용량은 225 mg/m², 175 mg/m², 135 mg/m였다.'),
                         'quantity_or_unit_changed')
        self.assertIsNone(rejection_reason('Four drug delivery systems were evaluated.', '4가지 약물 전달 시스템을 평가했다.'))
        self.assertEqual(rejection_reason('Where A_{MPS_t} denotes the amount,', '여기서 A는 양을 나타낸다.'),
                         'notation_changed')
        self.assertIsNone(rejection_reason('Onde estava o lugar (Timeo 52 b)?', '그 장소는 어디였나(티마이오스 52b)?'))

    def test_trial_outcome_ordinals_and_counts_allow_equivalents_only(self):
        self.assertIsNone(rejection_reason('Primary and secondary outcomes', '1차 및 2차 결과'))
        self.assertIsNone(rejection_reason('The primary outcome was control.', '주요 결과는 조절이었다.'))
        self.assertEqual(rejection_reason('The primary outcome was control.', '이차 결과는 조절이었다.'), 'number_changed')
        self.assertIsNone(rejection_reason('The next two steps use five different P-CABs.',
                                           '다음 두 단계는 5개의 다른 P-CABs를 사용한다.'))
        self.assertEqual(rejection_reason('The next two steps use five different P-CABs.',
                                         '다음 세 단계는 4개의 다른 P-CABs를 사용한다.'), 'number_changed')
        self.assertIsNone(rejection_reason('There are two function-message functions.', '두 가지 함수가 있다.'))
        self.assertIsNone(rejection_reason('Thirty-one (77.5%) of the participants made one and two visits.',
                                           '참가자 31명(77.5%)은 1회 및 2회 방문했다.'))

    def test_preserves_membership_blood_pressure_and_signed_interval_as_units(self):
        text = 'Here, w ∈ N(v) denotes a neighbor. At ≥160/100 mmHg, CI [−27%, −8%].'
        _, values = protect_literals(text)
        self.assertEqual(values, ['w ∈ N(v)', '≥160/100 mmHg', '[−27%, −8%]'])
        self.assertIsNone(rejection_reason('Here, w ∈ N(v) denotes a neighbor.', '여기서 w ∈ N(v)는 이웃을 나타낸다.'))
        self.assertEqual(rejection_reason('Here, w ∈ N(v) denotes a neighbor.', '여기서 w ∉ N(v)는 이웃을 나타낸다.'),
                         'notation_changed')
        self.assertEqual(rejection_reason('The RD was −17%.', '위험 차이는 17%였다.'), 'quantity_or_unit_changed')

    def test_worker_keeps_only_the_rejected_sentence_and_reports_why(self):
        source = SimpleNamespace(encode=lambda text: [text])
        target = SimpleNamespace(id_to_piece=lambda text: text, decode=lambda tokens: tokens[0])
        outputs = {
            'Use 50 µL.': '50 mL를 사용한다.',
            'Mix the sample.': '시료를 섞는다.',
            'Use reference R-122798.': '표준 R-12798을 사용한다.',
            'Use PXQ0001.': '수치를 누락한다.',
            'Use reference PXQ0001.': '표준 번호를 누락한다.',
        }
        engine = SimpleNamespace(translate_batch=lambda rows, **_: [
            SimpleNamespace(hypotheses=[[outputs[row[0]]]]) for row in rows
        ])
        blocks = [
            {'id': 'partial', 'text': 'Use 50 µL. Mix the sample.'},
            {'id': 'skipped', 'text': 'Use reference R-122798.'},
        ]
        with patch('translate.model', return_value=(source, target, engine)):
            result = translate(blocks)
            reader = translate(blocks, include_drafts=True)
        self.assertEqual(result['translations'], [])
        self.assertEqual(result['partial'], [])
        self.assertEqual(result['skipped'], ['partial', 'skipped'])
        self.assertEqual(result['issues'], [
            {'id': 'partial', 'sentence': 1, 'reason': 'quantity_or_unit_changed'},
            {'id': 'skipped', 'sentence': 1, 'reason': 'identifier_changed'},
        ])
        self.assertEqual(reader['skipped'], [])
        self.assertEqual(reader['partial'], ['partial', 'skipped'])
        self.assertEqual(reader['issues'], result['issues'])
        self.assertEqual(reader['translations'], [
            {'id': 'partial', 'translation': '50 mL를 사용한다. 시료를 섞는다.'},
            {'id': 'skipped', 'translation': '표준 R-12798을 사용한다.'},
        ])

    def test_reader_does_not_draw_broken_formula_markers_as_korean(self):
        source = SimpleNamespace(encode=lambda text: [text])
        target = SimpleNamespace(id_to_piece=lambda text: text, decode=lambda tokens: tokens[0])
        def decode(rows, **kwargs):
            return [SimpleNamespace(hypotheses=[[
                '측정한 식은 PXM9999로 제시했습니다.' if 'PXM' in row[0] else '조건을 설명했습니다.'
            ]]) for row in rows]
        engine = SimpleNamespace(translate_batch=decode)
        with patch('translate.model', return_value=(source, target, engine)):
            result = translate([{'id': 'p', 'text': 'The measured expression is PXM0001. The condition is described.'}],
                               include_drafts=True)
        self.assertEqual(result['partial'], ['p'])
        shown = result['translations'][0]['translation']
        self.assertIn('PXM0001', shown)
        self.assertIn('조건을 설명했습니다.', shown)
        self.assertNotIn('PXM9999', shown)


if __name__ == '__main__':
    unittest.main()
