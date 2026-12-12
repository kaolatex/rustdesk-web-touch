"""
Centralized ISO/IEC 25010 & ISO 9241-110 Compliant Microcopy Module
TouchDesk Host Agent v1.2.0

Standards enforced:
- Self-Descriptiveness: Consistent formal technical Thai/English vocabulary; verb-led action buttons.
- Error Tolerance: Strict 3-part error structure ([สิ่งที่เกิดขึ้น] [สาเหตุที่เป็นไปได้] [แนวทางแก้ไขทันที]).
- Consistency: Formal, concise, neutral register; zero informal particles and zero exclamation marks.
"""

APP_VERSION = "1.2.0"


def format_iso_error(event: str, cause: str, action: str) -> str:
    """Construct an ISO 9241-110 compliant 3-part error message."""
    return f"{event.strip()} {cause.strip()} {action.strip()}"


MESSAGES = {
    "window": {
        "title": "TouchDesk Host v{version}",
        "header_title": "TouchDesk Host",
        "version_badge": "v{version}",
        "footer_url": "เชื่อมต่อผ่านเบราว์เซอร์ที่ touchdesk.pages.dev",
    },
    "fields": {
        "device_id": "รหัสประจำเครื่อง",
        "password": "รหัสผ่านสำหรับเชื่อมต่อ",
    },
    "buttons": {
        "copy": "คัดลอก",
        "copied": "คัดลอกแล้ว",
        "change_password": "เปลี่ยนรหัสผ่าน",
        "check_update": "ตรวจสอบการอัปเดต",
        "checking_update": "กำลังตรวจสอบ...",
        "updating": "กำลังอัปเดต...",
        "minimize_tray": "ย่อเก็บในถาดระบบ",
        "quit": "ปิดโปรแกรม",
        "resolution_prefix": "ปรับความละเอียด: {mode}",
        "install_service": "ติดตั้งบริการระบบ (รองรับหน้าจอล็อก)",
        "uninstall_service": "ถอนการติดตั้งบริการระบบ",
    },
    "status": {
        "connecting": "กำลังเชื่อมต่อเซิร์ฟเวอร์สัญญาณ",
        "ready": "พร้อมรับการเชื่อมต่อ",
        "connected": "เชื่อมต่อระยะไกลแล้ว (P2P)",
        "reconnecting": "กำลังเชื่อมต่อใหม่",
        "service_active": "ทำงานในโหมดบริการระบบ (รองรับหน้าจอล็อก)",
    },
    "dialogs": {
        "password_change_title": "เปลี่ยนรหัสผ่านสำหรับเชื่อมต่อ",
        "password_change_prompt": "ระบุรหัสผ่านถาวรใหม่ (ความยาวอย่างน้อย 4 ตัวอักษร):",
        "password_warning_title": "รหัสผ่านไม่ตรงตามเงื่อนไข",
        "update_available_title": "พบเวอร์ชันใหม่ของ TouchDesk Host",
        "update_available_body": (
            "พบ TouchDesk Host เวอร์ชัน {latest} (เวอร์ชันปัจจุบันคือ {current})\n"
            "ต้องการดาวน์โหลดและติดตั้งการอัปเดตทันทีหรือไม่"
        ),
        "up_to_date_title": "ตรวจสอบการอัปเดตเสร็จสิ้น",
        "up_to_date_body": "โปรแกรม TouchDesk Host เวอร์ชัน {version} เป็นเวอร์ชันล่าสุดแล้ว",
        "update_applying_title": "กำลังติดตั้งการอัปเดต",
        "update_applying_body": (
            "ดาวน์โหลดเวอร์ชัน {latest} เสร็จสิ้น โปรแกรมจะปิดและเปิดใหม่โดยอัตโนมัติเพื่อเสร็จสิ้นการติดตั้ง"
        ),
        "update_error_title": "ไม่สามารถอัปเดตโปรแกรมได้",
        "already_running_title": "TouchDesk Host",
        "already_running_body": (
            "โปรแกรม TouchDesk Host กำลังทำงานอยู่ในระบบแล้ว\n"
            "กรุณาตรวจสอบไอคอนในถาดระบบบริเวณมุมขวาล่างของหน้าจอ"
        ),
        "service_title": "บริการระบบ TouchDesk",
        "service_installed_body": (
            "ติดตั้งและเริ่มการทำงานบริการระบบเรียบร้อยแล้ว "
            "เครื่องนี้พร้อมรับการควบคุมระยะไกลทั้งในหน้าจอล็อกและหน้าต่าง UAC"
        ),
        "service_uninstalled_body": (
            "ถอนการติดตั้งบริการระบบเรียบร้อยแล้ว โปรแกรมสลับกลับมาทำงานในโหมดผู้ใช้ปกติ"
        ),
        "service_error_title": "ไม่สามารถจัดการบริการระบบได้",
    },
    "tray": {
        "tooltip": "TouchDesk Host v{version}",
        "open": "เปิดหน้าต่าง TouchDesk Host",
        "copy_id": "คัดลอกรหัสประจำเครื่อง",
        "check_update": "ตรวจสอบการอัปเดต",
        "quit": "ปิดโปรแกรม",
    },
    "errors": {
        "wrong_password": format_iso_error(
            "การยืนยันตัวตนกับเครื่องปลายทางไม่สำเร็จ",
            "รหัสผ่านสำหรับเชื่อมต่อไม่ตรงกับค่าปัจจุบันบนโปรแกรม TouchDesk Host",
            "กรุณาตรวจสอบรหัสผ่านบนหน้าต่าง TouchDesk Host ของเครื่องเป้าหมายแล้วกรอกใหม่อีกครั้ง",
        ),
        "password_too_short": format_iso_error(
            "ไม่สามารถบันทึกรหัสผ่านใหม่ได้",
            "รหัสผ่านที่ระบุมีความยาวน้อยกว่า 4 ตัวอักษร",
            "กรุณาระบุรหัสผ่านที่มีความยาวตั้งแต่ 4 ตัวอักษรขึ้นไปแล้วบันทึกใหม่อีกครั้ง",
        ),
        "update_check_failed": format_iso_error(
            "ไม่สามารถตรวจสอบข้อมูลการอัปเดตได้",
            "อุปกรณ์อาจขาดการเชื่อมต่ออินเทอร์เน็ตหรือเซิร์ฟเวอร์ GitHub Releases ไม่ตอบสนองชั่วคราว",
            "กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ตแล้วเลือก ตรวจสอบการอัปเดต อีกครั้งในภายหลัง",
        ),
        "update_download_failed": format_iso_error(
            "ไม่สามารถดาวน์โหลดไฟล์ติดตั้งเวอร์ชันใหม่ได้",
            "การเชื่อมต่ออินเทอร์เน็ตอาจขัดข้องระหว่างการดาวน์โหลดหรือสิทธิ์การเขียนไฟล์ถูกจำกัด",
            "กรุณาตรวจสอบสัญญาณอินเทอร์เน็ตและพื้นที่จัดเก็บข้อมูลแล้วลองตรวจสอบการอัปเดตใหม่อีกครั้ง",
        ),
        "update_dev_mode": format_iso_error(
            "ไม่สามารถติดตั้งการอัปเดตอัตโนมัติได้ในโหมดนักพัฒนา",
            "โปรแกรมกำลังทำงานจากไฟล์ซอร์สโค้ด Python แทนไฟล์ปฏิบัติการแบบสแตนด์อโลน (.exe)",
            "กรุณาอัปเดตซอร์สโค้ดผ่านระบบควบคุมเวอร์ชัน Git หรือใช้งานผ่านไฟล์ TouchDesk-Host-Win64.exe",
        ),
        "service_install_failed": format_iso_error(
            "ไม่สามารถติดตั้งบริการระบบ TouchDesk ได้",
            "โปรแกรมอาจไม่ได้รับสิทธิ์ผู้ดูแลระบบหรือมีนโยบายความปลอดภัยของ Windows จำกัดไว้",
            "กรุณาคลิกขวาที่ไฟล์โปรแกรมแล้วเลือก Run as administrator จากนั้นลองติดตั้งบริการระบบใหม่อีกครั้ง",
        ),
        "service_uninstall_failed": format_iso_error(
            "ไม่สามารถถอนการติดตั้งบริการระบบ TouchDesk ได้",
            "โปรแกรมอาจไม่ได้รับสิทธิ์ผู้ดูแลระบบหรือบริการระบบกำลังอยู่ในสถานะหยุดทำงานค้างไว้",
            "กรุณาเปิดโปรแกรมด้วยสิทธิ์ผู้ดูแลระบบแล้วเลือก ถอนการติดตั้งบริการระบบ อีกครั้ง",
        ),
    },
}
