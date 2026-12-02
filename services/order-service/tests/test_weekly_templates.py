from typing import Any

import pytest
from pydantic import ValidationError

from order_service.application.templates import TemplateWrite

TEMPLATE: dict[str, Any] = {
    "name": "Дневная смена",
    "opens_at": "10:00",
    "closes_at": "18:00",
    "weekdays": [1, 2, 3, 4, 5],
    "enabled": True,
    "capacity": 20,
    "default_duration_minutes": 45,
    "max_duration_minutes": 90,
    "exceptions": [{"opens_at": "12:00", "closes_at": "14:00", "max_duration_minutes": 30}],
}


@pytest.mark.parametrize(
    "overrides",
    [
        {"weekdays": []},
        {"weekdays": [0]},
        {"weekdays": [1, 1]},
        {"opens_at": "18:00"},
        {"opens_at": "21:30"},
        {"opens_at": "10:00:00"},
        {"default_duration_minutes": 100},
        {"capacity": 0},
        {"exceptions": [{"opens_at": "09:00", "closes_at": "11:00", "max_duration_minutes": 10}]},
        {"exceptions": [{"opens_at": "17:00", "closes_at": "19:00", "max_duration_minutes": 10}]},
        {"exceptions": [{"opens_at": "13:00", "closes_at": "13:00", "max_duration_minutes": 10}]},
        {"exceptions": [{"opens_at": "12:00", "closes_at": "13:00", "max_duration_minutes": 90}]},
        {
            "exceptions": [
                {"opens_at": "12:00", "closes_at": "13:00", "max_duration_minutes": 20},
                {"opens_at": "12:59", "closes_at": "14:00", "max_duration_minutes": 30},
            ]
        },
    ],
)
def test_invalid_weekly_template(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        TemplateWrite.model_validate(TEMPLATE | overrides)
