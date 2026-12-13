
"""
Document Validator - Validation utilities for document uploads
"""

import mimetypes
import os
import re
from typing import ClassVar
import unicodedata


class DocumentValidator:
    """Document validation utilities"""


    MAX_FILE_SIZE: ClassVar[int] = 200 * 1024 * 1024


    ALLOWED_EXTENSIONS: ClassVar[set[str]] = {
        ".pdf",
        ".txt",
        ".md",
        ".docx",
        ".html",
        ".htm",
        ".xml",
        ".json",
        ".csv",
        ".xlsx",
        ".pptx",
        ".epub",
    }


    ALLOWED_MIME_TYPES: ClassVar[set[str]] = {
        "application/pdf",
        "text/plain",
        "text/markdown",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/rtf",
        "text/html",
        "application/xml",
        "text/xml",
        "application/json",
        "text/csv",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/epub+zip",
        "application/epub",
    }

    @staticmethod
    def _matching_extension(filename: str, allowed_extensions: set[str]) -> str:
        """Return the longest allowed suffix (for example ``.tar.gz``)."""
        lower_name = filename.lower()
        matches = [
            str(extension).lower()
            for extension in allowed_extensions
            if lower_name.endswith(str(extension).lower())
        ]
        return max(matches, key=len) if matches else ""

    @staticmethod
    def validate_upload_safety(
        filename: str, file_size: int | None, allowed_extensions: set[str] | None = None
    ) -> str:
        """
        Validate file upload safety

        Args:
            filename: Name of the file
            file_size: Size of the file in bytes, or None to skip size validation
            allowed_extensions: Optional override for allowed extensions

        Returns:
            Sanitized filename safe for filesystem use

        Raises:
            ValueError: If validation fails
        """

        if file_size is not None and file_size > DocumentValidator.MAX_FILE_SIZE:
            raise ValueError(
                f"File too large: {file_size} bytes. Maximum allowed: {DocumentValidator.MAX_FILE_SIZE} bytes"
            )


        normalized_filename = unicodedata.normalize("NFC", filename)
        safe_name = normalized_filename.replace("\\", "/").rsplit("/", 1)[-1]

        safe_name = re.sub(r"[\x00-\x1f\x7f]", "", safe_name)

        safe_name = re.sub(r'[<>:"/\\|?*]', "_", safe_name)


        allow_any_extension = allowed_extensions is not None and not allowed_extensions
        extension_source = (
            DocumentValidator.ALLOWED_EXTENSIONS
            if allowed_extensions is None
            else allowed_extensions
        )
        exts_to_check = {str(extension).lower() for extension in extension_source}
        ext = DocumentValidator._matching_extension(safe_name, exts_to_check)
        if ext:
            safe_name = f"{safe_name[: -len(ext)]}{ext}"
        else:
            stem, fallback_ext = os.path.splitext(safe_name)
            ext = fallback_ext.lower()
            safe_name = f"{stem}{ext}"

        if (
            not safe_name
            or safe_name in (".", "..")
            or safe_name.strip("_") == ""
            or (allow_any_extension and safe_name.startswith("."))
        ):
            raise ValueError("Invalid filename")


        if not allow_any_extension and ext not in exts_to_check:
            raise ValueError(
                f"Unsupported file type: {ext}. Allowed types: {', '.join(exts_to_check)}"
            )


        guessed_mime, _ = mimetypes.guess_type(safe_name.lower())
        if (
            allowed_extensions is None
            and guessed_mime
            and guessed_mime not in DocumentValidator.ALLOWED_MIME_TYPES
        ):
            raise ValueError(
                f"MIME type validation failed: {guessed_mime}. File may be malicious or corrupted."
            )

        return safe_name

    @staticmethod
    def get_file_info(filename: str, file_size: int) -> dict:
        """
        Get file information

        Args:
            filename: Name of the file
            file_size: Size of the file in bytes

        Returns:
            Dictionary with file information
        """
        ext = (
            DocumentValidator._matching_extension(filename, DocumentValidator.ALLOWED_EXTENSIONS)
            or os.path.splitext(filename.lower())[1]
        )
        return {
            "filename": filename,
            "extension": ext,
            "size_bytes": file_size,
            "size_mb": round(file_size / (1024 * 1024), 2),
            "is_allowed": ext in DocumentValidator.ALLOWED_EXTENSIONS,
        }

    @staticmethod
    def validate_file(path: str) -> dict:
        """
        Validate that a file exists, is readable, and has valid content.

        Args:
            path: Path to the file to validate

        Returns:
            File info dictionary

        Raises:
            ValueError: If file is missing or validation fails
        """
        if not os.path.exists(path):
            raise ValueError(f"File not found: {path}")

        if not os.path.isfile(path):
            raise ValueError(f"Not a file: {path}")

        if not os.access(path, os.R_OK):
            raise ValueError(f"File not readable: {path}")

        size = os.path.getsize(path)
        filename = os.path.basename(path)


        safe_name = DocumentValidator.validate_upload_safety(filename, size)

        return DocumentValidator.get_file_info(safe_name, size)
