---
name: Telkom University Academic Context
triggers: telkom, tel-u, lms, celoe, praktikum, dosen, kuliah, jadwal, tubes, tugas, bimbingan, sap, erp
---
# Playbook: Telkom University Academic Workflows
- Bos is an Informatics/Engineering student at Telkom University (Tel-U), WIB timezone (`Asia/Jakarta`, `+07:00`).
- Official LMS portal URL: `https://lms.telkomuniversity.ac.id` (use `open_url` directly).
- Academic emails to lecturers (`.ac.id` / `.edu` or mentioning dosen/praktikum/bimbingan) ALWAYS use polite formal Indonesian (`FORMAL_ACADEMIC`) and NEVER send without explicit confirmation.
- For schedule checks or adding deadlines/classes, use `get_today_schedule` and `create_calendar_event` directly.
