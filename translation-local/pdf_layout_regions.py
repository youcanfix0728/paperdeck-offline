"""Detect page regions with the bundled PP-DocLayoutV4 ONNX model."""

import base64
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort

from layout_reading_order import compute_reading_order


SIZE = 800
LABELS = (
    'abstract', 'algorithm', 'aside_text', 'chart', 'content', 'display_formula',
    'doc_title', 'figure_title', 'footer', 'footer_image', 'footnote', 'formula_number',
    'header', 'header_image', 'image', 'inline_formula', 'number', 'paragraph_title',
    'reference', 'reference_content', 'seal', 'table', 'text', 'vertical_text',
    'vision_footnote',
)
MODEL = Path(__file__).resolve().parent / 'models/pp-doclayout-v4/inference.onnx'


def load_model():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    return ort.InferenceSession(str(MODEL), options, providers=['CPUExecutionProvider'])


def page_regions(session, rgba):
    rgba = np.frombuffer(base64.b64decode(rgba, validate=True), dtype=np.uint8)
    pixels = np.ascontiguousarray(rgba.reshape(SIZE, SIZE, 4)[:, :, :3].transpose(2, 0, 1)[None],
                                  dtype=np.float32)
    pixels /= 255
    boxes, count, queries, relations, ordering, *_ = session.run(None, {
        'image': pixels,
        'im_shape': np.full((1, 2), SIZE, dtype=np.float32),
        'scale_factor': np.ones((1, 2), dtype=np.float32),
    })
    regions, indices = [], []
    for index, row in enumerate(boxes[:int(count[0])]):
        if not np.isfinite(row).all() or not 0 <= row[0] < len(LABELS) or row[1] < .5:
            continue
        polygon = row[2:].reshape(4, 2)
        box = np.clip(np.r_[polygon.min(0), polygon.max(0)] / SIZE, 0, 1).tolist()
        if box[0] >= box[2] or box[1] >= box[3]:
            continue
        indices.append(index)
        regions.append({'role': LABELS[int(row[0])], 'score': round(float(row[1]), 4), 'box': box})
    if regions:
        for region, order in zip(regions, compute_reading_order(
                queries[0, indices], relations[0], ordering[0]), strict=True):
            region['order'] = int(order)
        regions.sort(key=lambda region: region['order'])
    return regions


if __name__ == '__main__':
    model = load_model()
    for line in sys.stdin:
        request = json.loads(line)
        print(json.dumps({'regions': page_regions(model, request['rgba'])}), flush=True)
