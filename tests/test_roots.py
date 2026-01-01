import numpy as np
import pytest
from numpy.testing import assert_allclose

from numlab.roots import bisect, newton, reference_root


def f(x):
    return x**3 - 2.0 * x - 5.0


def df(x):
    return 3.0 * x**2 - 2.0


def test_bisect_matches_brent():
    assert_allclose(bisect(f, 2.0, 3.0), reference_root(f, 2.0, 3.0), atol=1e-9)


def test_newton_matches_brent():
    assert_allclose(newton(f, df, 2.0), reference_root(f, 2.0, 3.0), atol=1e-12)


def test_bisect_needs_a_sign_change():
    with pytest.raises(ValueError):
        bisect(np.exp, 0.0, 1.0)
