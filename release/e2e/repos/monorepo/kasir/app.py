from flask import Flask, jsonify

# The page is the build of web/, which the deployment brings along.
app = Flask(__name__, static_folder="web/dist", static_url_path="")


@app.get("/")
def page():
    return app.send_static_file("index.html")


@app.get("/api/total")
def total():
    return jsonify(total=42)
