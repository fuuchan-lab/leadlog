# OCR のモデル（PaddleOCR PP-OCRv5 mobile）

端末の中で文字を読み取るためのモデルです（`src/scan/paddle.ts`）。名刺の画像は端末の外に送りません。

| ファイル | 内容 |
| --- | --- |
| `PP-OCRv5_mobile_det.onnx` | 文字のある場所を探すモデル |
| `PP-OCRv5_mobile_rec.onnx` | 1行の文字を読むモデル（日本語・中国語・英語） |
| `ppocrv5_dict.txt` | 読める文字の一覧 |

- 出典: [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)（PaddlePaddle Authors）。ライセンスは Apache License 2.0。
- ONNX 形式のファイルは [ppu-paddle-ocr-models](https://github.com/PT-Perkasa-Pilar-Utama/ppu-paddle-ocr-models) が配っているもの、
  文字の一覧は PaddleOCR のリポジトリ（`ppocr/utils/dict/ppocrv5_dict.txt`）のもの。

SHA-256:

```
d7fe3ea74652890722c0f4d02458b7261d9f5ae6c92904d05707c9eb155c7924  PP-OCRv5_mobile_det.onnx
d253c3cbee6e507828a5271a30ab0ec8ae7c2a99d0cc8e6f844fe380809d22b3  PP-OCRv5_mobile_rec.onnx
d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b  ppocrv5_dict.txt
```
