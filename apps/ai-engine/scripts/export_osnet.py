"""Export trusted, locally supplied Torchreid weights for the ReID ONNX adapter.

Run from an environment with the official deep-person-reid package installed.
No weights are downloaded. Verify the code, dataset and weight license first.
"""
import argparse
from pathlib import Path
import torch


def main():
    """Validate feature weights and export a fixed preprocessing/output contract."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--weights', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--architecture', choices=['osnet_x1_0', 'osnet_ain_x1_0', 'osnet_x0_25'], default='osnet_ain_x1_0')
    args = parser.parse_args()
    output = Path(args.output)
    if output.exists():
        parser.error('Output already exists; choose a new path')
    from torchreid.models import build_model
    model = build_model(name=args.architecture, num_classes=1, pretrained=False, use_gpu=False)
    checkpoint = torch.load(args.weights, map_location='cpu', weights_only=True)
    state = checkpoint.get('state_dict', checkpoint)
    state = {key.removeprefix('module.'): value for key, value in state.items()
             if not key.removeprefix('module.').startswith('classifier.')}
    result = model.load_state_dict(state, strict=False)
    missing = [key for key in result.missing_keys if not key.startswith('classifier.')]
    if missing or result.unexpected_keys:
        raise ValueError('Weights do not match the selected OSNet feature architecture')
    model.eval()
    sample = torch.zeros(1, 3, 256, 128)
    with torch.inference_mode():
        embedding = model(sample)
    if embedding.ndim != 2 or embedding.shape[1] < 128:
        raise ValueError('Model did not return a person feature embedding')
    output.parent.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(model, sample, str(output), input_names=['images'], output_names=['embeddings'],
                      opset_version=17, dynamo=False)
    print(f'Exported {args.architecture} to {output}. Validate identity errors on your cameras before enabling.')


if __name__ == '__main__':
    main()
