import pokus


def test_public_api_is_empty_until_the_first_node_slice() -> None:
    assert pokus.__all__ == []
