# K and V for one layer, excluding padding.
pub fn kv_elements(tokens: Int, kv_heads: Int, head_dim: Int) -> Int {
    2 * tokens * kv_heads * head_dim
}
