"""Check the runner's ability to use KVM before fetching an emulator image."""
import errno
import fcntl
import os

# Linux x86_64 uapi/linux/kvm.h. No guest, memory or vCPU is started.
KVM_GET_API_VERSION = 0xAE00
KVM_CREATE_VM = 0xAE01


def probe():
    try:
        with open("/dev/kvm", "r+b", buffering=0) as kvm:
            if fcntl.ioctl(kvm, KVM_GET_API_VERSION) != 12:
                return "unsupported KVM API"
            # A container can see the device but lack permission to create a VM.
            os.close(fcntl.ioctl(kvm, KVM_CREATE_VM, 0))
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENODEV, errno.ENXIO, errno.ENOTTY,
                               errno.EOPNOTSUPP, errno.EACCES, errno.EPERM):
            raise
        return error.strerror or str(error)
    return None


if __name__ == "__main__":
    reason = probe()
    if reason:
        print(f"KVM unavailable on this runner: {reason}")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("status=kvm-unavailable" if reason else "status=ready", file=output)
