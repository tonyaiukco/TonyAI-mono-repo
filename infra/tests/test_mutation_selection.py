"""The disposable control and mutation must run the same selected test."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import check_mutations as runner
from check_mutations import MUTANTS, run_copy


class MutationSelection(unittest.TestCase):
    def test_named_control_and_assertion_are_required(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'infra'
            tests = root / 'tests'
            tests.mkdir(parents=True)
            path = tests / 'test_example.py'
            method = 'test_example.Example.test_selected'

            def write(body):
                path.write_text(
                    'import unittest\n'
                    'class Example(unittest.TestCase):\n'
                    '    def test_other(self): self.fail()\n'
                    '    def test_selected(self): ' + body + '\n'
                )

            write('pass')
            self.assertEqual(run_copy(root, method, 'fixture', control=True), [])
            with self.assertRaisesRegex(SystemExit, 'SURVIVED'):
                run_copy(root, method, 'fixture', control=False)
            with self.assertRaisesRegex(SystemExit, 'INVALID'):
                run_copy(root, 'test_example.py', 'fixture', control=True)
            with self.assertRaisesRegex(SystemExit, 'INVALID'):
                run_copy(root, method + '_missing', 'fixture', control=True)
            write('self.fail()')
            self.assertEqual(run_copy(root, method, 'fixture', control=False), [method])
            with self.assertRaisesRegex(SystemExit, 'INVALID'):
                run_copy(root, method, 'fixture', control=True)
            for body in ("self.skipTest('skipped')", 'raise ValueError()'):
                write(body)
                for control in (True, False):
                    with self.subTest(body=body, control=control), self.assertRaises(SystemExit):
                        run_copy(root, method, 'fixture', control=control)

    def test_unique_labels_and_edits(self):
        self.assertEqual(len({row[0] for row in MUTANTS}), len(MUTANTS))
        self.assertEqual(len({row[1:4] for row in MUTANTS}), len(MUTANTS))


class MutationShards(unittest.TestCase):
    def test_four_shards_cover_each_mutation_once_without_repeating_baseline(self):
        with patch('builtins.print'), patch.object(runner, 'check_regressions') as run, \
                patch.object(runner, 'suppression_checks') as suppression, \
                patch.object(runner.subprocess, 'run') as baseline:
            for index in range(1, 5):
                runner.main(['--shard', str(index)])
            parts = [call.args[0] for call in run.call_args_list]
            self.assertEqual(len(parts), 4)
            for index, part in enumerate(parts):
                self.assertTrue(part)
                self.assertEqual(part, MUTANTS[index::4])
            self.assertCountEqual([row for part in parts for row in part], MUTANTS)
            suppression.assert_not_called()
            baseline.assert_not_called()

    def test_baseline_and_local_default_fail_closed(self):
        with patch('builtins.print'), patch.object(runner, 'check_regressions') as run, \
                patch.object(runner, 'suppression_checks') as suppression, \
                patch.object(runner.subprocess, 'run') as baseline:
            baseline.return_value.returncode = 0
            runner.main(['--baseline-only'])
            suppression.assert_called_once_with()
            baseline.assert_called_once()
            run.assert_not_called()
            runner.main([])
            run.assert_called_once_with(MUTANTS)
            self.assertEqual(suppression.call_count, 2)
            self.assertEqual(baseline.call_count, 2)
            run.reset_mock()
            baseline.return_value.returncode = 1
            for args in ([], ['--baseline-only']):
                with self.assertRaisesRegex(SystemExit, 'unmodified tests'):
                    runner.main(args)
            run.assert_not_called()

    def test_bad_shard_or_mixed_modes_are_rejected(self):
        with patch('sys.stderr'), patch.object(runner, 'check_regressions') as run:
            for args in (['--shard', '0'], ['--shard', '5'], ['--shard', '2', '--suppression-only'],
                         ['--shard', '1', '--baseline-only'], ['--shard']):
                with self.subTest(args=args), self.assertRaises(SystemExit) as refusal:
                    runner.main(args)
                self.assertEqual(refusal.exception.code, 2)
            run.assert_not_called()
