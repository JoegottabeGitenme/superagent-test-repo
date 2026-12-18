"""Numerical integration on a fixed grid."""
from collections.abc import Callable

import numpy as np
from scipy import integrate

Func = Callable[[np.ndarray], np.ndarray]


def trapezoid(f: Func, a: float, b: float, n: int = 100) -> float:
    """Composite trapezoid rule with n intervals."""
    x = np.linspace(a, b, n + 1)
    y = f(x)
    h = (b - a) / n
    return float(h * (0.5 * y[0] + y[1:-1].sum() + 0.5 * y[-1]))


def simpson(f: Func, a: float, b: float, n: int) -> float:
    """Composite Simpson's rule with n (even) intervals."""
    if n % 2:
        raise ValueError("n must be even for Simpson's rule")
    x = np.linspace(a, b, n + 1)
    y = f(x)
    h = (b - a) / n
    return float(h / 3.0 * (y[0] + 4.0 * y[1:-1:2].sum() + 2.0 * y[2:-1:2].sum() + y[-1]))


def reference(f: Func, a: float, b: float) -> tuple[float, float]:
    """SciPy's adaptive quadrature: (value, estimated absolute error)."""
    value, err = integrate.quad(f, a, b)
    return value, err
