"""Tests for the VPS llama.cpp recipe worker."""

import importlib
import json
from time import time
from uuid import uuid4

import boto3
import pytest


def _worker():
    return importlib.import_module("ai.vps_worker")


def _seed(env, *, job_id=None, ext="mp4"):
    job_id = job_id or env["job_id"]
    now = int(time())
    env["table"].put_item(Item={
        "pk": "job#" + job_id, "job_id": job_id,
        "execution_arn": env["arn"], "status": "processing", "stage": "video_analysis",
        "object_etag": "source", "samples": 320000, "deadline": now + 600,
        "ttl": now + 3600, "lock_pk": "lock#browser", "key": f"uploads/{job_id}.{ext}",
    })
    env["table"].put_item(Item={"pk": "lock#browser", "job_id": job_id, "ttl": now + 3600})
    env["s3"].put_object(Bucket="test-videos", Key=f"uploads/{job_id}.{ext}", Body=b"video")
    env["s3"].put_object(Bucket="test-videos", Key=f"transcripts/{job_id}.json", Body=json.dumps({
        "results": {"items": [{"type": "pronunciation", "start_time": "1.0", "end_time": "2.0",
                               "alternatives": [{"content": "ghee"}]}]},
    }).encode())
    env["s3"].put_object(Bucket="test-videos", Key=f"status/{job_id}.json", Body=json.dumps({
        "job_id": job_id, "status": "processing", "stage": "video_analysis",
    }).encode())
    return job_id


def _read(env, key):
    with env["s3"].get_object(Bucket="test-videos", Key=key)["Body"] as body:
        return json.load(body)


def _client():
    return boto3.client("dynamodb", region_name="ap-south-1")


def test_candidate_jobs_keeps_full_uuid(env):
    worker = _worker()
    job_id = str(uuid4())
    env["s3"].put_object(Bucket="test-videos", Key=f"status/{job_id}.json", Body=b"{}")
    env["s3"].put_object(Bucket="test-videos", Key=f"recipes/{job_id}.json", Body=b"{}")
    assert worker._candidate_jobs(env["s3"]) == [job_id]


def test_call_vlm_uses_schema_and_rejects_truncation(monkeypatch, tmp_path):
    worker = _worker()
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"jpeg")
    captured = {}

    class Response:
        def __init__(self, choice):
            self.choice = choice

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return json.dumps({"choices": [self.choice]}).encode()

    def fake_urlopen(request, timeout):
        captured["payload"] = json.loads(request.data)
        return Response({
            "finish_reason": "stop",
            "message": {"content": '{"title":"T","ingredients":[],"steps":[],"analysis":{}}'},
        })

    monkeypatch.setattr(worker.urllib.request, "urlopen", fake_urlopen)

    assert worker._call_vlm([frame], "evidence")["title"] == "T"
    format = captured["payload"]["response_format"]
    assert format["type"] == "json_schema"
    schema = format["json_schema"]["schema"]
    assert schema["required"] == ["title", "ingredients", "steps", "analysis"]
    assert schema["properties"]["ingredients"]["maxItems"] == 4

    monkeypatch.setattr(worker.urllib.request, "urlopen", lambda request, timeout: Response({
        "finish_reason": "length", "message": {"content": "{}"},
    }))
    with pytest.raises(ValueError, match="token limit"):
        worker._call_vlm([frame], "evidence")


def test_process_writes_recipe_and_completes(env, monkeypatch, tmp_path):
    worker = _worker()
    job_id = _seed(env)
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"jpeg")
    calls = []

    def fake_frames(video, directory, limit):
        assert video.exists()
        return [frame]

    def fake_vlm(frames, evidence):
        calls.append(evidence)
        return {
            "title": "Ghee recipe",
            "ingredients": [{"name": "ghee", "quantity": None, "measurement_status": "unknown"}],
            "steps": [{"instruction": "Heat ghee", "start_seconds": 1, "end_seconds": 2}],
            "analysis": {"timestamped_observations": [
                {"observation": "ghee in pan", "start_seconds": 1, "end_seconds": 2},
            ]},
        }

    monkeypatch.setattr(worker, "_extract_frames", fake_frames)
    monkeypatch.setattr(worker, "_call_vlm", fake_vlm)
    worker._process(env["s3"], _client(), job_id)

    assert len(calls) == 1
    assert "ghee" in calls[0]
    recipe = _read(env, f"recipes/{job_id}.json")
    assert recipe["title"] == "Ghee recipe"
    assert recipe["ingredients"][0]["quantity"] is None
    assert recipe["steps"][0]["start_seconds"] == 1.0
    analysis = _read(env, f"analysis/{job_id}.json")
    assert analysis["timestamped_observations"][0]["observation"] == "ghee in pan"
    assert _read(env, f"status/{job_id}.json")["status"] == "completed"

    job = env["table"].get_item(Key={"pk": "job#" + job_id}, ConsistentRead=True)["Item"]
    assert job["status"] == "completed"
    assert job["stage"] == "recipe_generation"
    assert "completed_at" in job
    assert not env["table"].get_item(Key={"pk": "lock#browser"}).get("Item")

    worker._process(env["s3"], _client(), job_id)
    assert len(calls) == 1


def test_process_failure_releases_lock(env, monkeypatch, tmp_path):
    worker = _worker()
    job_id = _seed(env)
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"jpeg")
    monkeypatch.setattr(worker, "_extract_frames", lambda *args: [frame])
    monkeypatch.setattr(worker, "_call_vlm", lambda *args: (_ for _ in ()).throw(RuntimeError("private")))

    worker._process(env["s3"], _client(), job_id)

    job = env["table"].get_item(Key={"pk": "job#" + job_id}, ConsistentRead=True)["Item"]
    assert job["status"] == "failed"
    assert job["failure_code"] == "RecipeGenerationFailed"
    assert not env["table"].get_item(Key={"pk": "lock#browser"}).get("Item")
    assert _read(env, f"status/{job_id}.json")["error"] == "Job processing failed"


def test_process_recovers_interrupted_claim(env, monkeypatch, tmp_path):
    worker = _worker()
    job_id = _seed(env)
    env["table"].update_item(
        Key={"pk": "job#" + job_id},
        UpdateExpression="SET #stage=:stage",
        ExpressionAttributeNames={"#stage": "stage"},
        ExpressionAttributeValues={":stage": "recipe_generation"},
    )
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"jpeg")
    monkeypatch.setattr(worker, "_extract_frames", lambda *args: [frame])
    monkeypatch.setattr(worker, "_call_vlm", lambda *args: {
        "title": "Recovered", "ingredients": [], "steps": [{"instruction": "Heat"}], "analysis": {},
    })

    worker._process(env["s3"], _client(), job_id)

    assert _read(env, f"recipes/{job_id}.json")["title"] == "Recovered"
    assert _read(env, f"status/{job_id}.json")["status"] == "completed"


def test_normalize_repairs_model_timestamps(env):
    worker = _worker()
    recipe, analysis = worker._normalize({
        "ingredients": [{"name": "salt", "quantity": "null", "measurement_status": "weird"}],
        "steps": [
            {"instruction": "Boil", "start_seconds": 4, "end_seconds": 2},
            {"instruction": "Stir", "start_seconds": 9, "end_seconds": 12},
        ],
        "analysis": {"video_actions": ["stirring"], "timestamped_observations": [
            {"observation": "pan", "start_seconds": 5, "end_seconds": 4},
        ]},
    }, env["job_id"], 10)
    assert recipe.ingredients[0].measurement_status == "unknown"
    assert recipe.steps[0].end_seconds == 4
    assert recipe.steps[1].start_seconds >= recipe.steps[0].start_seconds
    assert recipe.steps[1].end_seconds == 10
    assert analysis.timestamped_observations[0].end_seconds == 5
