"""Запуск: .venv\\Scripts\\python.exe -m unittest test_media_upload -v"""
import asyncio
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

import bridge


class RequestStream:
    def __init__(self, chunks):
        self.chunks = chunks

    async def stream(self):
        for chunk in self.chunks:
            yield chunk


class MediaUploadTest(unittest.TestCase):
    def upload(self, chunks, filename):
        return asyncio.run(bridge.media_upload(RequestStream(chunks), filename))

    def test_streams_file_to_device_and_removes_temporary_copy(self):
        pushed = {}

        def push_media(serial, source):
            pushed.update(serial=serial, source=source, data=Path(source).read_bytes())
            return {"ok": True, "dest": "/sdcard/DCIM/Camera/holiday_photo.mp4"}

        with mock.patch.object(bridge.device_profile, "push_media", push_media):
            result = self.upload([b"video-", b"data"], r"C:\uploads\holiday photo.MP4")

        self.assertEqual(pushed["serial"], bridge.DEFAULT_SERIAL)
        self.assertEqual(pushed["data"], b"video-data")
        self.assertEqual(Path(pushed["source"]).name, "holiday_photo.mp4")
        self.assertFalse(Path(pushed["source"]).exists())
        self.assertEqual(result["name"], "holiday_photo.mp4")
        self.assertEqual(result["size"], 10)
        self.assertTrue(result["ok"])

    def test_rejects_unsupported_file_type(self):
        with self.assertRaises(HTTPException) as raised:
            self.upload([b"data"], "document.pdf")

        self.assertEqual(raised.exception.status_code, 400)

    def test_rejects_empty_file_without_calling_device(self):
        with mock.patch.object(bridge.device_profile, "push_media") as push_media:
            with self.assertRaises(HTTPException) as raised:
                self.upload([], "photo.jpg")

        self.assertEqual(raised.exception.status_code, 400)
        push_media.assert_not_called()


if __name__ == "__main__":
    unittest.main()
