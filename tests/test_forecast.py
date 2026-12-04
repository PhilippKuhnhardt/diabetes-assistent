import unittest
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import ClassVar

from app import forecast
from app.analysis import stats

TODAY = date(2026, 10, 4)
KEY = ("dinner", None)


def point(days_ago, value, meal="dinner", hour=18, day_type=None):
    day = TODAY - timedelta(days=days_ago)
    at = datetime(day.year, day.month, day.day, hour, tzinfo=UTC)
    return {"id": f"{meal}-{days_ago}", "day": day, "at": at, "key": (meal, day_type), "value": Decimal(value)}


def predict(points, percentile="37.5", half_life=7, lookback=28):
    return forecast.predict(points, KEY, TODAY, Decimal(percentile), Decimal(half_life), lookback)


def base_factor(point: dict, *args: Decimal) -> Decimal:
    """forecast.base_factor for a meal that has one."""
    value = forecast.base_factor(point, *args)
    assert value is not None
    return value


class WeightedQuantileTests(unittest.TestCase):
    def test_equal_weights_match_the_analysis_quartile(self):
        values = [Decimal(value) for value in ("0.8", "1.0", "1.1", "1.2", "1.5")]
        for fraction in ("0.25", "0.375", "0.5", "0.75"):
            self.assertEqual(
                forecast.weighted_quantile([(value, Decimal(1)) for value in values], Decimal(fraction)),
                stats.quartile(values, Decimal(fraction)),
            )

    def test_one_extreme_recent_day_moves_the_suggestion_by_at_most_one_place(self):
        history = [point(age, "1.0") for age in range(2, 12)] + [point(age, "1.2") for age in range(12, 20)]
        self.assertEqual(predict(history)["units_per_ke"], Decimal("1.0"))
        self.assertEqual(predict([*history, point(1, "3.0")])["units_per_ke"], Decimal("1.0"))

    def test_shorter_half_life_follows_recent_meals_faster(self):
        # Two weeks of 1.4 IE/KE, then a week at 1.0.
        history = [point(age, "1.0") for age in range(1, 8)] + [point(age, "1.4") for age in range(8, 22)]
        strong = predict(history, "50", 3)["units_per_ke"]
        weak = predict(history, "50", 14)["units_per_ke"]
        self.assertLess(strong, weak)

    def test_lookback_leaves_out_older_meals(self):
        history = [point(age, "1.0") for age in range(1, 15)] + [point(age, "2.0") for age in range(15, 29)]
        self.assertEqual(predict(history, lookback=14)["count"], 14)
        self.assertEqual(predict(history, lookback=14)["units_per_ke"], Decimal("1.0"))
        self.assertEqual(predict(history, lookback=28)["count"], 28)

    def test_today_and_too_few_meals_give_no_value(self):
        history = [point(0, "1.0")] + [point(age, "1.0") for age in range(1, 4)]
        result = predict(history)
        self.assertEqual(result["count"], 3)
        self.assertIsNone(result["units_per_ke"])


class BacktestTests(unittest.TestCase):
    def test_counts_where_the_endpoint_glucose_would_have_landed(self):
        points = [point(age, "1.0") for age in range(2, 20)]
        for item, value in zip(points[:4], ("1.2", "1.3", "1.4", "1.5"), strict=False):
            item["value"] = Decimal(value)
        target = point(1, "1.0")
        # 40 g at KF 50: Σ[g × KF] = 2000, so 0.1 IE/KE more lowers the endpoint by 20 mg/dL.
        target.update({"end_glucose": Decimal(150), "carbs_isf": Decimal(2000)})
        result = forecast.backtest([*points, target], TODAY - timedelta(days=1), [(28, Decimal(7), Decimal(100))])
        row = result["rows"][0]
        self.assertEqual(len(row["predictions"]), 1)
        self.assertAlmostEqual(row["predictions"][0], Decimal("1.5"), places=20)
        # 0.5 IE/KE too much: target 120 − 0.5 × 2000 / 10 = 20 mg/dL, below the range.
        self.assertEqual(len(row["glucose"]), 1)
        self.assertAlmostEqual(row["glucose"][0], Decimal(20), places=20)
        stats = result["stats"][0]
        self.assertEqual((stats["below"], stats["in_range"], stats["above"], stats["glucose_count"]), (1, 0, 0, 1))

    def test_all_variants_are_compared_on_the_same_meals(self):
        # Meals 16–27 days ago only reach the 28-day lookback, so 14-day predictions need recent meals.
        points = [point(age, "1.0") for age in range(1, 4)] + [point(age, "1.0") for age in range(16, 28)]
        variants = [(14, Decimal(7), Decimal(50)), (28, Decimal(7), Decimal(50))]
        result = forecast.backtest(points, TODAY - timedelta(days=3), variants)
        self.assertEqual(result["stats"][0]["count"], result["stats"][1]["count"])
        self.assertEqual(result["stats"][0]["count"], 0)
        alone = forecast.backtest(points, TODAY - timedelta(days=3), variants[1:])
        self.assertEqual(alone["stats"][0]["count"], 3)

    def test_rows_without_endpoint_glucose_are_left_out_of_the_ranges(self):
        points = [point(age, "1.0") for age in range(1, 20)]
        stats = forecast.backtest(points, TODAY - timedelta(days=2), [(28, Decimal(7), Decimal(50))])["stats"][0]
        self.assertEqual(stats["count"], 2)
        self.assertEqual(stats["glucose_count"], 0)
        self.assertIsNone(stats["mean_glucose"])
        self.assertIsNone(stats["median_glucose"])

    def test_mean_and_median_of_the_simulated_endpoint_glucose(self):
        points = [point(age, "1.0") for age in range(4, 20)]
        # The prediction is 1.0 IE/KE; real factors 0.9, 1.0 and 1.4 end 20 below, at and 80 above the target.
        for age, factor in ((1, "0.9"), (2, "1.0"), (3, "1.4")):
            target = point(age, factor)
            target.update({"end_glucose": Decimal(150), "carbs_isf": Decimal(2000)})
            points.append(target)
        stats = forecast.backtest(points, TODAY - timedelta(days=3), [(28, Decimal(7), Decimal(50))], Decimal(120))[
            "stats"
        ][0]
        self.assertEqual((stats["mean_glucose"], stats["median_glucose"]), (Decimal(140), Decimal(120)))

    def test_a_perfect_factor_lands_on_the_target_whatever_the_measured_course(self):
        # Checked cases, 50 g at KF 40 (S = 2000), suggestion = calculated factor:
        # A: 5 IE, 120 → 180; B: start 180, 5 IE + 2 IE correction, end 110; C: like A with sport −30.
        # The old formula gave 180, 110 and 150; with the dose corrected to the target all end at 120.
        points = [point(age, "1.3") for age in range(4, 20)]
        for age, end in ((1, 180), (2, 110), (3, 150)):
            target = point(age, "1.3")
            target.update({"end_glucose": Decimal(end), "carbs_isf": Decimal(2000)})
            points.append(target)
        result = forecast.backtest(points, TODAY - timedelta(days=3), [(28, Decimal(7), Decimal(50))], Decimal(120))
        self.assertEqual([row["glucose"] for row in result["rows"]], [[Decimal(120)]] * 3)
        self.assertEqual(result["stats"][0]["in_range"], 3)


class SurchargeTests(unittest.TestCase):
    def sized(self, days_ago, grams, carbs_isf, base="0.8"):
        # A meal whose real factor is base plus the 40 mg/dL surcharge spread over its size.
        item = point(days_ago, "0")
        grams, carbs_isf = Decimal(grams), Decimal(carbs_isf)
        item.update(
            {
                "carbs_g": grams,
                "carbs_isf": carbs_isf,
                "end_glucose": Decimal(120),
                "value": Decimal(base) + forecast.surcharge_units_per_ke(grams, carbs_isf),
            }
        )
        return item

    def test_surcharge_grows_up_to_forty_grams(self):
        self.assertEqual(forecast.surcharge_share(Decimal(10)), Decimal("0.25"))
        self.assertEqual(forecast.surcharge_share(Decimal(40)), Decimal(1))
        self.assertEqual(forecast.surcharge_share(Decimal(120)), Decimal(1))

    def test_factor_without_surcharge(self):
        # 60 g at KF 30: Σ[g × KF] = 1800, the surcharge is 10 × 40 / 1800 IE/KE.
        meal = point(1, "1.2")
        meal.update({"carbs_g": Decimal(60), "carbs_isf": Decimal(1800)})
        self.assertAlmostEqual(base_factor(meal), Decimal("1.2") - Decimal(400) / Decimal(1800), places=20)
        self.assertIsNone(forecast.base_factor(point(1, "1.2")))

    def test_backtest_surcharge_column_fits_small_and_large_meals(self):
        # Small meals (50 g, S 1500) and large ones (100 g, S 4000) share a base factor of 0.8:
        # the plain median lands between them, the surcharge column hits the small meal exactly.
        history = [self.sized(age, 50, 1500) if age % 2 else self.sized(age, 100, 4000) for age in range(2, 10)]
        target = self.sized(1, 50, 1500)
        result = forecast.backtest(
            [*history, target],
            TODAY - timedelta(days=1),
            [(8, Decimal(3), Decimal(50)), (8, Decimal(3), "surcharge")],
            Decimal(120),
            Decimal(50),
        )
        plain, surcharge = result["rows"][0]["glucose"]
        self.assertNotEqual(plain, Decimal(120))
        self.assertEqual(surcharge.quantize(Decimal("0.0001")), Decimal(120))

    def test_fat_meals_carry_the_fat_surcharge(self):
        meal = point(1, "1.2")
        meal.update({"carbs_g": Decimal(60), "carbs_isf": Decimal(1800), "fat": True})
        self.assertAlmostEqual(
            base_factor(meal, Decimal(80), Decimal(120)),
            Decimal("1.2") - Decimal(2000) / Decimal(1800),
            places=20,
        )
        self.assertAlmostEqual(
            base_factor({**meal, "fat": False}, Decimal(80), Decimal(120)),
            Decimal("1.2") - Decimal(800) / Decimal(1800),
            places=20,
        )
        # Without a surcharge (plain percentile) there is no fat surcharge either.
        self.assertEqual(forecast.base_factor(meal, Decimal(0), Decimal(120)), Decimal("1.2"))

    def test_fat_surcharge_keeps_fat_meals_from_raising_the_others(self):
        # Base factor 0.6 for every meal; fat meals need 200 mg/dL more over the same carbs.
        history = []
        for age in range(2, 10):
            meal = self.sized(age, 60, 1800, base="0.6")
            if age % 2:
                meal["fat"] = True
                meal["value"] += Decimal(1200) / Decimal(1800)
            history.append(meal)
        lean, fat = self.sized(1, 60, 1800, base="0.6"), {**self.sized(1, 60, 1800, base="0.6"), "fat": True}
        values = forecast.base_history(history, KEY, TODAY, 30, Decimal(40), Decimal(120))
        self.assertTrue(all(abs(value - Decimal("0.6")) < Decimal("1e-9") for value, _ in values))
        self.assertEqual(
            forecast.predict_surcharge(values, Decimal(40), Decimal(7), lean, Decimal(40), Decimal(120)), lean["value"]
        )
        self.assertAlmostEqual(
            forecast.predict_surcharge(values, Decimal(40), Decimal(7), fat, Decimal(40), Decimal(120)),
            lean["value"] + Decimal(1200) / Decimal(1800),
        )

    def test_place_scale_is_the_median_of_actual_over_suggested(self):
        history = [self.sized(age, 60, 1800, base="0.8") for age in range(2, 40)]
        for age, share in ((3, "0.7"), (10, "0.8"), (20, "0.9")):
            item = next(meal for meal in history if (TODAY - meal["day"]).days == age)
            item["value"] *= Decimal(share)
            item["place_id"] = 7
        result = forecast.place_scale(history, 7, TODAY, Decimal(50), Decimal(7), 30, "surcharge", Decimal(40))
        self.assertEqual(result["count"], 3)
        self.assertGreater(result["scale"], Decimal("0.7"))
        self.assertLess(result["scale"], Decimal("0.85"))
        # Fewer than 3 meals: no scale yet.
        fewer = forecast.place_scale(
            history, 7, TODAY - timedelta(days=8), Decimal(50), Decimal(7), 30, "surcharge", Decimal(40)
        )
        self.assertEqual(fewer["count"], 2)
        self.assertIsNone(fewer["scale"])

    def test_meals_with_their_own_place_factor_stay_out_of_the_base(self):
        # Canteen meals need 0.6 of the others; they must not pull the others' factor down, and their
        # place factor is measured against the factor of the others alone.
        history = [self.sized(age, 60, 1800, base="0.8") for age in range(2, 30)]
        for meal in history:
            if (TODAY - meal["day"]).days % 3 == 0:
                meal.update({"value": meal["value"] * Decimal("0.6"), "place_id": 5, "own_place": True})
        values = forecast.base_history(history, KEY, TODAY, 30, Decimal(40))
        self.assertTrue(all(abs(value - Decimal("0.8")) < Decimal("1e-9") for value, _ in values))
        self.assertEqual(
            forecast.predict(history, KEY, TODAY, Decimal(50), Decimal(7), 30)["count"],
            sum(not meal.get("own_place") for meal in history),
        )
        scale = forecast.place_scale(history, 5, TODAY, Decimal(50), Decimal(7), 30, "surcharge", Decimal(40))
        self.assertEqual(scale["scale"].quantize(Decimal("0.0001")), Decimal("0.6"))

    def test_place_scale_is_clamped(self):
        history = [self.sized(age, 60, 1800, base="0.8") for age in range(2, 40)]
        for age in (3, 4, 5):
            item = next(meal for meal in history if (TODAY - meal["day"]).days == age)
            item["value"] *= 3
            item["place_id"] = 1
        self.assertEqual(
            forecast.place_scale(history, 1, TODAY, Decimal(50), Decimal(7), 30, "percentile")["scale"],
            Decimal("1.5"),
        )

    def test_backtest_surcharge_needs_the_meal_size(self):
        history = [self.sized(age, 50, 1500) for age in range(2, 10)]
        result = forecast.backtest(
            [*history, point(1, "1.0")], TODAY - timedelta(days=1), [(8, Decimal(3), "surcharge")]
        )
        self.assertEqual(result["stats"][0]["count"], 0)

    def test_dose_adds_the_surcharge_once_scaled_by_the_carbs(self):
        from tests.rules import dosing

        now = datetime(2026, 10, 4, 10, tzinfo=UTC)
        settings = {
            "timezone": "Europe/Berlin",
            "ic_schedule": [{"start_minute": 0, "grams_per_unit": "10"}],
            "isf_schedule": [{"start_minute": 0, "mgdl_per_unit": "40"}],
            "dose_target_mgdl": "120",
            "dose_cautious_target_mgdl": "150",
        }
        entries = [{"at": now - timedelta(minutes=5), "sgv": 120}]
        plain = dosing.suggest("20", settings, entries, [], now, auto_units_per_ke=Decimal(1))
        meal = dosing.suggest(
            "20",
            settings,
            entries,
            [],
            now,
            auto_units_per_ke=Decimal(1),
            auto_surcharge_mgdl=Decimal(40),
            surcharge_share=forecast.surcharge_share,
        )
        # 20 g: half of the 40 mg/dL surcharge at KF 40 is 0.5 IE on top of 2 IE for the carbs.
        self.assertEqual(Decimal(meal["auto_surcharge_units"]), Decimal("0.5"))
        self.assertEqual(Decimal(meal["auto_carb_units"]) - Decimal(plain["auto_carb_units"]), Decimal("0.5"))
        self.assertEqual(Decimal(meal["auto_entry_units"]), Decimal("2.5"))


class DayTypeRatioTests(unittest.TestCase):
    def breakfast(self, days_ago, value):
        item = point(days_ago, value, meal="breakfast", hour=8)
        kind = "free" if item["day"].weekday() >= 5 else "work"
        item.update({"key": ("breakfast", kind), "day_type": kind})
        return item

    def test_stress_surcharge_against_the_two_work_days_before_and_after(self):
        # Work days around the weekend 14 and 15 days ago need 1.5 IE/KE, all others 1.0; Wednesdays
        # are odd (3.0) but too far from any weekend to count. Free days are always 0.8 × their neighbours,
        # so work days carry a stress surcharge of 1 / 0.8 − 1 = 25 %.
        points = []
        for age in range(40):
            day = TODAY - timedelta(days=age)
            level = Decimal("1.5") if 12 <= age <= 17 else Decimal("1.0")
            value = level * Decimal("0.8") if day.weekday() >= 5 else Decimal("3.0") if day.weekday() == 2 else level
            points.append(self.breakfast(age, value))
        result = forecast.day_type_ratios(points, TODAY)["meals"]["breakfast"]
        self.assertEqual(
            (result["single_median"], result["single_min"], result["single_max"]),
            (Decimal("0.25"), Decimal("0.25"), Decimal("0.25")),
        )
        # Saturdays and Sundays within 30 days (today is a Sunday, so the last weekend only has days before).
        self.assertEqual(len(result["singles"]), 10)
        self.assertEqual((result["singles"][-1]["before"], result["singles"][-1]["after"]), (2, 0))
        self.assertEqual((result["singles"][0]["before"], result["singles"][0]["after"]), (2, 2))
        self.assertEqual(result["free_count"], 10)

    def test_without_free_days_there_is_no_surcharge(self):
        points = [dict(point(age, "1.0", meal="breakfast"), day_type="work") for age in range(1, 10)]
        points.append(dict(point(1, "0.5"), day_type="free"))
        meals = forecast.day_type_ratios(points, TODAY)["meals"]
        # Only breakfast is evaluated; the free dinner does not count.
        self.assertEqual(list(meals), ["breakfast"])
        result = meals["breakfast"]
        self.assertEqual((result["work_count"], result["free_count"]), (9, 0))
        self.assertIsNone(result["surcharge"])
        self.assertEqual(result["singles"], [])


if __name__ == "__main__":
    unittest.main()


class TuningTests(unittest.TestCase):
    def sized(self, days_ago, value, grams=60, carbs_isf=1800):
        item = point(days_ago, value)
        item.update({"carbs_g": Decimal(grams), "carbs_isf": Decimal(carbs_isf), "end_glucose": Decimal(120)})
        return item

    def test_surcharge_amount_is_configurable(self):
        meal = self.sized(1, "1.2")
        self.assertAlmostEqual(base_factor(meal, Decimal(20)), Decimal("1.2") - Decimal(200) / Decimal(1800), places=20)
        self.assertEqual(forecast.base_factor(meal, Decimal(0)), Decimal("1.2"))

    def test_a_zero_surcharge_variant_is_the_plain_percentile(self):
        history = [
            self.sized(age, value) for age, value in zip(range(1, 20), ["0.8", "1.0", "1.3", "1.1"] * 5, strict=False)
        ]
        result = forecast.backtest(
            history,
            TODAY - timedelta(days=10),
            [(28, Decimal(7), Decimal(50)), (28, Decimal(7), Decimal(50), Decimal(0))],
        )
        self.assertEqual(result["stats"][0], result["stats"][1])

    def test_each_tuning_row_uses_the_meals_its_options_can_predict(self):
        # Only the 30-day lookback reaches meals 9–20 days back, so the 8-day option needs recent meals.
        history = [self.sized(age, "1.0") for age in range(9, 21)] + [self.sized(age, "1.0") for age in (1, 2)]
        rows = {
            row["key"]: row
            for row in forecast.tuning(history, TODAY - timedelta(days=2), 30, Decimal(7), Decimal("37.5"), Decimal(0))
        }
        self.assertEqual(rows["percentile"]["meal_count"], 2)
        self.assertEqual(rows["lookback"]["meal_count"], 0)
        self.assertEqual(
            [option["value"] for option in rows["surcharge"]["options"]],
            [Decimal(value) for value in (0, 20, 40, 60, 80)],
        )
        self.assertEqual(sum(option["active"] for option in rows["percentile"]["options"]), 1)

    def test_verdicts(self):
        def option(below, in_range, above, active=False):
            return {
                "below": below,
                "in_range": in_range,
                "above": above,
                "glucose_count": below + in_range + above,
                "active": active,
            }

        self.assertEqual(forecast.judge([option(5, 20, 5, True), option(6, 19, 5)])["verdict"], "none")
        self.assertEqual(forecast.judge([option(5, 20, 5, True), option(10, 20, 0)])["verdict"], "shift")
        options = [option(8, 14, 8, True), option(3, 24, 3)]
        self.assertEqual(forecast.judge(options)["verdict"], "better")
        self.assertTrue(options[1]["best"])

    def test_tradeoff_line_keeps_only_strategies_not_beaten_on_both_sides(self):
        history = [
            self.sized(age, value)
            for age, value in zip(range(1, 40), ["0.7", "1.0", "1.4", "0.9", "1.2"] * 8, strict=False)
        ]
        result = forecast.tradeoffs(history, TODAY - timedelta(days=20), 15, Decimal(7), Decimal("37.5"), Decimal(40))
        line = result["line"]
        self.assertTrue(line)
        self.assertEqual([option["below"] for option in line], sorted(option["below"] for option in line))
        for option in line:
            self.assertFalse(
                any(
                    other["below"] <= option["below"]
                    and other["above"] <= option["above"]
                    and (other["below"], other["above"]) != (option["below"], option["above"])
                    for other in result["cloud"]
                )
            )
        self.assertEqual(result["current"]["changes"], [])
        self.assertIsNotNone(result["current"]["median_glucose"])
        for option in line:
            self.assertEqual(
                option["delta_median_glucose"], option["median_glucose"] - result["current"]["median_glucose"]
            )

    def test_worked_example_adds_the_surcharge_once(self):
        history = [self.sized(age, "1.0", 60, 1800) for age in range(1, 6)]
        example = forecast.explain(history, KEY, TODAY, 15, Decimal(7), Decimal(50), Decimal(30))
        base = Decimal(1) - Decimal(300) / Decimal(1800)
        self.assertEqual(example["units_per_ke"], base)
        self.assertAlmostEqual(example["carb_units"], 6 * base, places=20)
        self.assertEqual(example["surcharge_units"], Decimal(1))
        self.assertAlmostEqual(example["total_units"], 6 * base + 1, places=20)


class VacationTests(unittest.TestCase):
    """Vacation meals in the Automatik."""

    PERIODS: ClassVar[list] = [{"start_day": "2026-11-08", "end_day": "2026-12-05"}]

    def counted(self, today, days_back, mode):
        from app.services import factors

        return factors.counted_days(date.fromisoformat(today), days_back, self.PERIODS, mode)

    def test_after_a_vacation_its_days_are_skipped_and_earlier_days_move_up(self):
        days = self.counted("2026-12-08", 30, "separate")
        self.assertEqual(len(days), 31)
        real = [day.isoformat() for day, _ in days]
        self.assertEqual(real[:4], ["2026-12-08", "2026-12-07", "2026-12-06", "2026-11-07"])
        self.assertFalse(any("2026-11-08" <= day <= "2026-12-05" for day in real))
        # The day before the vacation counts as 3 days old, not 31.
        self.assertEqual(days[3][1], date(2026, 12, 5))
        self.assertEqual(
            [counted for _, counted in days], [date(2026, 12, 8) - timedelta(days=offset) for offset in range(31)]
        )
        self.assertEqual(self.counted("2026-12-08", 30, "vacation_only"), days)

    def test_during_a_vacation_separate_counts_all_and_vacation_only_only_vacation(self):
        mixed = self.counted("2026-11-11", 30, "separate")
        self.assertEqual([day for day, _ in mixed], [counted for _, counted in mixed])
        self.assertEqual(len(mixed), 31)
        only = self.counted("2026-11-11", 30, "vacation_only")
        self.assertEqual([day.isoformat() for day, _ in only], ["2026-11-11", "2026-11-10", "2026-11-09", "2026-11-08"])

    def test_all_counts_every_day_and_no_vacation_changes_nothing(self):
        every = self.counted("2026-12-08", 30, "all")
        self.assertEqual(every, [(date(2026, 12, 8) - timedelta(days=o),) * 2 for o in range(31)])
        from app.services import factors

        self.assertEqual(factors.counted_days(date(2026, 12, 8), 30, [], "separate"), every)

    def test_meal_points_after_vacation_use_meals_before_it(self):
        from unittest.mock import patch

        from app.services import factors

        def payload(day):
            return {
                "meals": [
                    {
                        "id": "m-" + day,
                        "meal": "lunch",
                        "at": day + "T11:00:00+00:00",
                        "calculation": {"factor_units_per_ke": "2" if "2026-11-08" <= day <= "2026-12-05" else "1"},
                    }
                ]
            }

        with (
            patch.object(factors.day_view, "day_payload", side_effect=lambda day, refresh=False: payload(day)),
            patch.object(factors.marks, "analysis_exclusions", return_value=set()),
            patch.object(factors.place_store, "all_places", return_value=[]),
        ):
            points = factors.meal_points(date(2026, 12, 8), 30, {}, self.PERIODS, mode="separate")
            self.assertEqual({point["value"] for point in points}, {Decimal(1)})
            self.assertEqual(points[3]["real_day"], date(2026, 11, 7))
            prediction = forecast.predict(points, ("lunch", None), date(2026, 12, 8), Decimal(50), Decimal(14), 30)
            self.assertEqual(prediction["units_per_ke"], Decimal(1))
            during = factors.meal_points(date(2026, 11, 12), 30, {}, self.PERIODS, mode="vacation_only")
            self.assertEqual({point["value"] for point in during}, {Decimal(2)})
            self.assertEqual(len(during), 5)
            mixed = factors.meal_points(date(2026, 11, 12), 30, {}, self.PERIODS, mode="separate")
            self.assertEqual(len(mixed), 31)


class MissTrendTests(unittest.TestCase):
    """Analyse → Werte: the miss against the Automatik suggestion, week by week (2026-11-27)."""

    SETTINGS: ClassVar[dict] = {
        "auto_percentile": "37.5",
        "auto_half_life_days": 7,
        "auto_lookback_days": 30,
        "auto_method": "percentile",
    }

    def points(self, values):
        # One dinner a day, newest last; Σ[g × KF] = 500, so a factor 0.1 above the suggestion is +5 mg/dL.
        return [
            {**point(len(values) - index, value), "carbs_isf": Decimal(500), "carbs_g": Decimal(50)}
            for index, value in enumerate(values)
        ]

    def test_suggestion_miss_is_the_factor_error_in_mgdl(self):
        from app.services import summary

        points = self.points(["1"] * 6 + ["1.4"])
        suggested, deviation = summary.suggestion_miss(points, points[-1], self.SETTINGS)
        self.assertEqual(suggested, Decimal(1))
        self.assertEqual(deviation, Decimal(20))
        self.assertEqual(summary.suggestion_miss(points, points[2], self.SETTINGS), (None, None))  # < 4 before

    def test_trend_names_a_drift_only_after_three_weeks_the_same_way(self):
        from app.services import summary

        rising = [str(1 + Decimal(index) / 20) for index in range(56)]  # the need grows every day
        trend = summary.miss_trend(self.points(rising), self.SETTINGS, TODAY)
        self.assertEqual(len(trend["weeks"]), summary.TREND_WEEKS)
        self.assertEqual(trend["kinds"]["dinner"]["drift"], "up")
        self.assertIsNone(trend["kinds"]["lunch"]["drift"])
        self.assertTrue(all(cell["count"] == 0 for cell in trend["kinds"]["lunch"]["weeks"]))
        steady = summary.miss_trend(self.points(["1"] * 56), self.SETTINGS, TODAY)
        self.assertIsNone(steady["kinds"]["dinner"]["drift"])
        self.assertEqual(Decimal(steady["kinds"]["dinner"]["weeks"][-1]["median_deviation_mgdl"]), 0)
