"""Database access for the whole app.

Create the SQLAlchemy engine and SessionLocal from DATABASE_URL (config.py),
and provide a `get_db` dependency for routers. Two lightweight tables
(per backend/API.md):

    profiles (id PK 'master', data JSONB, updated_at)
    jobs     (id PK, analysis JSONB {keywords, applicationNotes}, cv JSONB,
              cv_fr JSONB nullable, ai_used Boolean)
"""

from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import declarative_base, sessionmaker
from app.core.config import settings

engine = create_engine(settings.DATABASE_URL, pool_pre_ping=True)

SessionLocal = sessionmaker(autoflush=False , autocommit=False , bind=engine)

Base = declarative_base()

def ensure_columns():
    """Add columns introduced after the first release to an existing DB.
    create_all() never ALTERs tables, so old pgdata volumes would 500."""
    with engine.begin() as conn:
        cols = {c["name"] for c in inspect(conn).get_columns("jobs")}
        if "cv_fr" not in cols:
            conn.exec_driver_sql("ALTER TABLE jobs ADD COLUMN cv_fr JSONB")
        if "ai_used" not in cols:
            conn.exec_driver_sql("ALTER TABLE jobs ADD COLUMN ai_used BOOLEAN DEFAULT FALSE")


def get_db():
    db = SessionLocal()
    try:
        yield db 
    finally:
        db.close()    