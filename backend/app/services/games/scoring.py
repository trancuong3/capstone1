def stars_for_round(mistakes: int, hints: int) -> int:
    """Award at least one star; mistakes and hints reduce the maximum of three."""
    # Vòng đã hoàn thành bắt đầu từ 3 sao. Mỗi lỗi
    # hoặc lần xin gợi ý mất một sao, tối đa mất hai.
    return max(1, 3 - min(2, max(0, mistakes) + max(0, hints)))
