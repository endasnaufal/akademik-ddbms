-- Skema ini identik di setiap shard.
-- students, transcripts, enrollments: fragmentasi horizontal berdasarkan student_id (co-located).
-- courses: tabel referensi yang direplikasi penuh ke semua shard.

CREATE TABLE students (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  major      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE transcripts (
  student_id INTEGER PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  credits    INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
  gpa        NUMERIC(3,2) NOT NULL DEFAULT 0 CHECK (gpa >= 0 AND gpa <= 4)
);

CREATE TABLE courses (
  id      INTEGER PRIMARY KEY,
  code    TEXT NOT NULL UNIQUE,
  name    TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits > 0),
  quota   INTEGER NOT NULL CHECK (quota >= 0)
);

CREATE TABLE enrollments (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id INTEGER NOT NULL REFERENCES students(id),
  course_id  INTEGER NOT NULL REFERENCES courses(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (student_id, course_id)
);

CREATE INDEX idx_enrollments_student ON enrollments(student_id);
CREATE INDEX idx_enrollments_course ON enrollments(course_id);
