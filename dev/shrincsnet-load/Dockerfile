FROM python:3.14-alpine@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193
# The MIT-licensed test framework of the network's own node: the reference signers, pinned by commit.
ADD https://github.com/shrincsnet/bitcoin-dev.git#8067cc7d2e93995eff81c93a8f2fd43a24282ccf:test/functional/test_framework /app/test_framework
COPY load.py /app/
RUN mkdir /state && chown 10001:10001 /state
USER 10001
VOLUME /state
CMD ["python3", "/app/load.py"]
