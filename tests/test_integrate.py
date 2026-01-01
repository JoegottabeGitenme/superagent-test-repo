import numpy as np
from numpy.testing import assert_allclose

from numlab.integrate import reference, trapezoid


def test_trapezoid_is_exact_for_lines():
    assert_allclose(trapezoid(lambda x: 3.0 * x + 1.0, 0.0, 2.0, n=4), 8.0)


def test_trapezoid_converges_to_quad():
    g = lambda x: np.exp(-x**2)
    ref, _ = reference(g, 0.0, 2.0)
    assert abs(trapezoid(g, 0.0, 2.0, n=512) - ref) < 1e-6
