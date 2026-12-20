"""CPU inference for the locked Original VietOCR 0.3.12 Transformer.

Only the line pass uses this module. Preserve VietOCR's image-width groups for
the encoder and the final causal check. The temporary mixed-width decoder can
only suggest token IDs. A divergent or close decision replays the whole
original width group with the published Predictor. No other reader's text
enters this module. All attention state is local to a single call.
"""
from __future__ import annotations

from collections import defaultdict
import math

# Upstream translate() starts at 0 and loops while length <= 128.
_STEPS = 129
_START, _END = 1, 2
_MIN_LOGIT_GAP = 0.002


def _propose(lang, memories):
    """One new query per line and step, with per-layer keys and values."""
    import torch
    from torch.nn import functional as fn

    decoder = lang.transformer.decoder
    batch = len(memories)
    width = lang.d_model
    lengths = torch.tensor([len(row) for row in memories])
    encoded = torch.nn.utils.rnn.pad_sequence(memories, batch_first=True)
    # In scaled_dot_product_attention True means visible. Right padding
    # only fills the temporary batch. No row may attend to a padded column.
    visible = (torch.arange(encoded.shape[1])[None, :] < lengths[:, None])[:, None, None, :]

    def heads(tensor, count):
        return tensor.view(batch, -1, count, width // count).transpose(1, 2)

    def attend(module, query, keys, values, mask=None):
        result = fn.scaled_dot_product_attention(
            heads(query, module.num_heads), keys, values, attn_mask=mask
        )
        return module.out_proj(result.transpose(1, 2).reshape(batch, 1, width))

    cache = []
    for layer in decoder.layers:
        if layer.norm_first or layer.self_attn.batch_first:
            raise ValueError("Unexpected VietOCR decoder configuration")
        cross = layer.multihead_attn
        keys, values = fn.linear(
            encoded, cross.in_proj_weight[width:], cross.in_proj_bias[width:]
        ).chunk(2, -1)
        count = layer.self_attn.num_heads
        history = encoded.new_empty((batch, count, _STEPS, width // count))
        cache.append((layer, history, torch.empty_like(history),
                      heads(keys, cross.num_heads).contiguous(),
                      heads(values, cross.num_heads).contiguous()))

    tokens = torch.full((batch, _STEPS + 1), _START, dtype=torch.long)
    finished = torch.zeros(batch, dtype=torch.bool)
    for step in range(_STEPS):
        hidden = lang.embed_tgt(tokens[:, step:step + 1]) * math.sqrt(width) + lang.pos_enc.pe[step]
        for layer, keys, values, encoder_keys, encoder_values in cache:
            own = layer.self_attn
            query, key, value = fn.linear(hidden, own.in_proj_weight, own.in_proj_bias).chunk(3, -1)
            keys[:, :, step:step + 1] = heads(key, own.num_heads)
            values[:, :, step:step + 1] = heads(value, own.num_heads)
            # The one query sees exactly the prefix, never uninitialized slots.
            context = attend(own, query, keys[:, :, :step + 1], values[:, :, :step + 1])
            hidden = layer.norm1(hidden + context)
            cross = layer.multihead_attn
            query = fn.linear(hidden, cross.in_proj_weight[:width], cross.in_proj_bias[:width])
            hidden = layer.norm2(hidden + attend(cross, query, encoder_keys, encoder_values, visible))
            hidden = layer.norm3(hidden + layer.linear2(layer.activation(layer.linear1(hidden))))
        tokens[:, step + 1] = lang.fc(decoder.norm(hidden))[:, 0].argmax(-1)
        finished |= tokens[:, step + 1] == _END
        if finished.all():
            break
    return tokens[:, :step + 2]


def _agrees(tokens, scores) -> bool:
    """Verify through the first EOS, including that EOS, for every line."""
    import torch

    if (scores.shape[:2] != tokens[:, 1:].shape or not tokens[:, 0].eq(_START).all()
            or not tokens.eq(_END).any(dim=1).all()):
        return False
    active = tokens[:, :-1].eq(_END).cumsum(1).eq(0)
    values, indices = scores.topk(2, dim=-1)
    stable = torch.isfinite(values).all(-1) & (values[:, :, 0] - values[:, :, 1] > _MIN_LOGIT_GAP)
    matches = indices[:, :, 0] == tokens[:, 1:]
    return bool(((stable & matches) | ~active).all())


def _decode_groups(engine, images, groups):
    import torch

    model = engine.model
    model.eval()
    encoded = []
    memories = [None] * len(images)
    for group in groups.values():
        batch = torch.cat([tensor for _, tensor in group], 0)
        memory = model.transformer.forward_encoder(model.cnn(batch))
        indices = [index for index, _ in group]
        for column, index in enumerate(indices):
            memories[index] = memory[:, column]
        encoded.append((indices, memory))

    proposed = _propose(model.transformer, memories)
    output = [None] * len(images)
    for indices, memory in encoded:
        tokens = proposed[indices]
        # The original decoder masks future tokens. One forward call therefore
        # checks every prefix in its own width group, including short lines.
        active = tokens[:, :-1].eq(_END).cumsum(1).eq(0)
        length = int(active.sum(1).max())
        tokens = tokens[:, :length + 1]
        scores, _ = model.transformer.forward_decoder(tokens[:, :-1].T.contiguous(), memory)
        if _agrees(tokens, scores):
            lines = engine.vocab.batch_decode(tokens.tolist())
        else:
            lines = engine.predict_batch([images[i] for i in indices])
        for index, line in zip(indices, lines, strict=True):
            output[index] = line
    return output


def predict_verified(engine, images):
    """Called under the existing inference lock and torch.inference_mode()."""
    from vietocr.tool.translate import process_input

    settings = engine.config["dataset"]
    groups = defaultdict(list)
    for index, image in enumerate(images):
        tensor = process_input(
            image, settings["image_height"], settings["image_min_width"], settings["image_max_width"]
        )
        groups[tensor.shape[-1]].append((index, tensor))
    # Equal-width lines already run together in VietOCR's native predictor.
    if len(groups) < 3:
        return engine.predict_batch(images)
    return _decode_groups(engine, images, groups)
