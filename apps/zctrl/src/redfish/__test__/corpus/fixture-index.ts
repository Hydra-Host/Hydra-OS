import type { FixturePin } from './corpus-document.js';

export const FIXTURE_PINS: readonly FixturePin[] = [
  {
    "name": "aivres-ast2600/kr6288-x2-a0-r0-00__bios-06.09.01__bmc-5.20.00",
    "sha256": "4ee9dfa1418c68cfca899053c8074f374a3115c1a71dc1b3e5a2682554e8a6a5",
    "minVectors": {
      "documents": 13
    },
    "provenance": {
      "sample": "aivres/ast2600/kr6288-x2-a0-r0-00",
      "model": "KR6288-X2-A0-R0-00",
      "biosVersion": "06.09.01 (2025-08-18 16:11:31)",
      "bmcVersion": "5.20.00 (2025-07-11 09:14:48)",
      "redfishVersion": "1.13.0",
      "captureDate": "unknown",
      "bytesBefore": 12926227,
      "bytesAfter": 497733,
      "documentsBefore": 565,
      "documentsAfter": 13,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "aivres-openbmc/fru-null-board__bios-03.03.01__bmc-2.01.e1",
    "sha256": "1b0a14e7b0dfc58eabc6b91e039d18d402b0ccfa3084d1536994a6b3fe5f3865",
    "minVectors": {
      "documents": 8
    },
    "provenance": {
      "sample": "ami/openbmc/intel",
      "model": "NULL",
      "biosVersion": "03.03.01",
      "bmcVersion": "2.01.e1(2025-05-12 06:45:47)",
      "redfishVersion": "1.18.0",
      "captureDate": "unknown",
      "bytesBefore": 13685214,
      "bytesAfter": 63504,
      "documentsBefore": 608,
      "documentsAfter": 8,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "aivres-openbmc/kr9288x3__bios-03.03.01__bmc-2.01.e1",
    "sha256": "74268be1f379b2f00acbac4dac3cef822cd50b16d03d7ff9ee2baed6d8fa193d",
    "minVectors": {
      "documents": 32
    },
    "provenance": {
      "sample": "aivres/openbmc/kr9288x3",
      "model": "KR9288X3",
      "biosVersion": "03.03.01",
      "bmcVersion": "2.01.e1(2025-05-12 06:45:47)",
      "redfishVersion": "1.18.0",
      "captureDate": "unknown",
      "bytesBefore": 13686105,
      "bytesAfter": 131229,
      "documentsBefore": 610,
      "documentsAfter": 32,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "ami-megarac/asrockrack-board__bios-p3.50__bmc-1.23.0",
    "sha256": "6ec91057449eb004191902aa9bbbb2a3491247470725188620ee90379d9798b2",
    "minVectors": {
      "documents": 8
    },
    "provenance": {
      "sample": "ami/bmc/41062141930",
      "model": " ",
      "biosVersion": "P3.50",
      "bmcVersion": "1.23.0",
      "redfishVersion": "1.8.0",
      "captureDate": "unknown",
      "bytesBefore": 5372718,
      "bytesAfter": 123200,
      "documentsBefore": 1502,
      "documentsAfter": 8,
      "prunedRegistryEntries": 867,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "ami-megarac/hpe-cray-xd670__bios-cuxd670-5.32-v2.04__bmc-1.20.00",
    "sha256": "f588c92101040ad71aab1f76562ed764b1be1549860250353d122912deab3eae",
    "minVectors": {
      "documents": 9
    },
    "provenance": {
      "sample": "ami/bmc/38810600",
      "model": "HPE Cray XD670",
      "biosVersion": "CUXD670_5.32_v2.04",
      "bmcVersion": "1.20.00",
      "redfishVersion": "1.11.0",
      "captureDate": "unknown",
      "bytesBefore": 13118961,
      "bytesAfter": 35676,
      "documentsBefore": 2655,
      "documentsAfter": 9,
      "prunedRegistryEntries": 245,
      "discovery": {
        "registry": 8,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "ami-megarac/tencent-board__bios-1.20.00__bmc-1.25.2",
    "sha256": "d099c750e32cda01f2325e88947290797e2251823801bf352e81a70b9ece1edd",
    "minVectors": {
      "documents": 8
    },
    "provenance": {
      "sample": "ami/bmc/514222860",
      "model": "",
      "biosVersion": "1.20.00",
      "bmcVersion": "1.25.2",
      "redfishVersion": "1.5.0",
      "captureDate": "unknown",
      "bytesBefore": 2661683,
      "bytesAfter": 40584,
      "documentsBefore": 306,
      "documentsAfter": 8,
      "prunedRegistryEntries": 629,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "cisco-cbmc/cai-845a-m8__bios-1.6.0__bmc-2.0-1.250096",
    "sha256": "85a72c1f98fc743b083b51a8f03d249030015f4ab099fadcb81ac4e5ab17b9b3",
    "minVectors": {
      "documents": 10
    },
    "provenance": {
      "sample": "cisco/cbmc/cai-845a-m8",
      "model": "CAI-845A-M8",
      "biosVersion": "1.6.0",
      "bmcVersion": "2.0(1.250096)",
      "redfishVersion": "1.17.0",
      "captureDate": "unknown",
      "bytesBefore": 8403130,
      "bytesAfter": 90629,
      "documentsBefore": 1114,
      "documentsAfter": 10,
      "prunedRegistryEntries": 1033,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "idrac9/poweredge-r760xa__bios-2.4.4__bmc-7.10.90.00",
    "sha256": "8aec1d06981735e06fd3938c130425f07b528c41da0273454a84faf6ba26860f",
    "minVectors": {
      "documents": 13
    },
    "provenance": {
      "sample": "dell/idrac9/r760xa",
      "model": "PowerEdge R760xa",
      "biosVersion": "2.4.4",
      "bmcVersion": "7.10.90.00",
      "redfishVersion": "1.20.1",
      "captureDate": "unknown",
      "bytesBefore": 14531439,
      "bytesAfter": 488174,
      "documentsBefore": 1122,
      "documentsAfter": 13,
      "prunedRegistryEntries": 612,
      "discovery": {
        "registry": 262,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "idrac9/poweredge-r7615__bios-1.12.4__bmc-7.20.30.50",
    "sha256": "2e0659946b7d1b7bf31e779ff96ccd70bbff9ef459ea0e338454c4fa305ea3d5",
    "minVectors": {
      "documents": 13
    },
    "provenance": {
      "sample": "dell/idrac9/r7615",
      "model": "PowerEdge R7615",
      "biosVersion": "1.12.4",
      "bmcVersion": "7.20.30.50",
      "redfishVersion": "1.20.1",
      "captureDate": "unknown",
      "bytesBefore": 14061231,
      "bytesAfter": 441980,
      "documentsBefore": 1346,
      "documentsAfter": 13,
      "prunedRegistryEntries": 585,
      "discovery": {
        "registry": 232,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "idrac9/poweredge-xe9680__bios-2.9.4__bmc-7.20.80.50",
    "sha256": "16af73ef810f0c8a7f9c5e5dac7969d8eeb1d5142cf3cfd2e2a4bce51731d13d",
    "minVectors": {
      "documents": 27
    },
    "provenance": {
      "sample": "dell/idrac9/xe9680",
      "model": "PowerEdge XE9680",
      "biosVersion": "2.9.4",
      "bmcVersion": "7.20.80.50",
      "redfishVersion": "1.20.1",
      "captureDate": "unknown",
      "bytesBefore": 26202683,
      "bytesAfter": 563402,
      "documentsBefore": 2670,
      "documentsAfter": 27,
      "prunedRegistryEntries": 653,
      "discovery": {
        "registry": 262,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "ilo4/proliant-dl360-gen9__bios-p89-v2.42__bmc-2.80",
    "sha256": "43f5c0e575f7d2bc8b774daee822dad65c80eb2d6b3a5cf82decc348fda1deef",
    "minVectors": {
      "documents": 9
    },
    "provenance": {
      "sample": "hp/ilo4/dl360",
      "model": "ProLiant DL360 Gen9",
      "biosVersion": "P89 v2.42 (04/25/2017)",
      "bmcVersion": "iLO 4 v2.80",
      "redfishVersion": "1.0.0",
      "captureDate": "unknown",
      "bytesBefore": 3071472,
      "bytesAfter": 35494,
      "documentsBefore": 334,
      "documentsAfter": 9,
      "prunedRegistryEntries": 224,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "supermicro-openbmc/r12spd__bios-1.2a__bmc-51.02.25.00",
    "sha256": "eb08ec12e8b7e18a1620f37c62746affcdad9ee0e86ea005730d9a8195692e85",
    "minVectors": {
      "documents": 8
    },
    "provenance": {
      "sample": "supermicro/openbmc/r12spd",
      "model": "R12SPD",
      "biosVersion": "1.2a",
      "bmcVersion": "51.02.25.00",
      "redfishVersion": "1.17.0",
      "captureDate": "unknown",
      "bytesBefore": 1417701,
      "bytesAfter": 22039,
      "documentsBefore": 445,
      "documentsAfter": 8,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "supermicro/super-server__bios-3.4__bmc-3.93",
    "sha256": "af54fad6b7cabb31da423c331a5497f92771fb735c1f4b8738eea9d3c51ab929",
    "minVectors": {
      "documents": 7
    },
    "provenance": {
      "sample": "supermicro/aspeed/superserver",
      "model": "Super Server",
      "biosVersion": "3.4",
      "bmcVersion": "3.93",
      "redfishVersion": "1.0.1",
      "captureDate": "unknown",
      "bytesBefore": 576648,
      "bytesAfter": 10208,
      "documentsBefore": 102,
      "documentsAfter": 7,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "supermicro/sys-2029tp-hc1r-g2-fs011__bios-4.0__bmc-01.74.13",
    "sha256": "ed1d745effcef09bb22898d3b2c6b7d9f9f0af30137d598d564810031e6cc015",
    "minVectors": {
      "documents": 11
    },
    "provenance": {
      "sample": "supermicro/aspeed/sys-2029tp-hc1r",
      "model": "SYS-2029TP-HC1R-G2-FS011",
      "biosVersion": "4.0",
      "bmcVersion": "01.74.13",
      "redfishVersion": "1.8.0",
      "captureDate": "unknown",
      "bytesBefore": 1276512,
      "bytesAfter": 13656,
      "documentsBefore": 223,
      "documentsAfter": 11,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "supermicro/sys-4029gp-trt2__bios-4.0__bmc-6.64",
    "sha256": "7b2af485c2a43fb97c1c0b2b412a58cb0cbb8d8deb7572a5ab633345407a9cbe",
    "minVectors": {
      "documents": 9
    },
    "provenance": {
      "sample": "supermicro/aspeed/sys-4029gp-trt2",
      "model": "SYS-4029GP-TRT2",
      "biosVersion": "4.0",
      "bmcVersion": "6.64",
      "redfishVersion": "1.0.1",
      "captureDate": "unknown",
      "bytesBefore": 4088498,
      "bytesAfter": 11946,
      "documentsBefore": 712,
      "documentsAfter": 9,
      "prunedRegistryEntries": 0,
      "discovery": {
        "registry": 0,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "supermicro/sys-421ge-nbrt-lcc__bios-2.6a__bmc-01.03.30",
    "sha256": "edcb7c1c55e04a2ac4907f528f9dba36c3792a18678784e0504feabea4b07084",
    "minVectors": {
      "documents": 11
    },
    "provenance": {
      "sample": "supermicro/aspeed/sys-421ge-nbrt",
      "model": "SYS-421GE-NBRT-LCC",
      "biosVersion": "BIOS Date: 04/22/2025 Ver 2.6a",
      "bmcVersion": "01.03.30",
      "redfishVersion": "1.14.0",
      "captureDate": "unknown",
      "bytesBefore": 4485651,
      "bytesAfter": 228924,
      "documentsBefore": 672,
      "documentsAfter": 11,
      "prunedRegistryEntries": 646,
      "discovery": {
        "registry": 67,
        "displayNameToAttr": 67
      }
    }
  },
  {
    "name": "supermicro/sys-821ge-tnhr-lc0-hp001__bios-2.5a__bmc-01.01.06",
    "sha256": "fbbeeed96c90840a03e99bcd82c51373a8cc77c6ed54f58ee7b3efc0c87bdd30",
    "minVectors": {
      "documents": 11
    },
    "provenance": {
      "sample": "supermicro/aspeed/sys-821ge-tnhr",
      "model": "SYS-821GE-TNHR-LC0-HP001",
      "biosVersion": "2.5a",
      "bmcVersion": "01.01.06",
      "redfishVersion": "1.11.0",
      "captureDate": "unknown",
      "bytesBefore": 4432987,
      "bytesAfter": 404948,
      "documentsBefore": 1093,
      "documentsAfter": 11,
      "prunedRegistryEntries": 695,
      "discovery": {
        "registry": 16,
        "displayNameToAttr": 10
      }
    }
  },
  {
    "name": "xcc2/thinksystem-sr675-v3__bios-qge122d__bmc-qgx336d-5.10",
    "sha256": "4ac50c8bcc70f867eb0140092aeb8a3f9fa25cc59da57df99f795789038422d0",
    "minVectors": {
      "documents": 10
    },
    "provenance": {
      "sample": "lenovo/xcc3/sr675",
      "model": "ThinkSystem SR675 V3",
      "biosVersion": "QGE122D",
      "bmcVersion": "QGX336D 5.10 2024-02-29",
      "redfishVersion": "1.15.0",
      "captureDate": "unknown",
      "bytesBefore": 3912019,
      "bytesAfter": 66744,
      "documentsBefore": 828,
      "documentsAfter": 10,
      "prunedRegistryEntries": 226,
      "discovery": {
        "registry": 8,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "xcc2/thinksystem-sr680a-v3__bios-r3e106i__bmc-r3x308m-3.10",
    "sha256": "b0a16dc6c81d392fca083468aa31cfd0a0770a418e5616b2317d1f9eb3d73b6a",
    "minVectors": {
      "documents": 10
    },
    "provenance": {
      "sample": "lenovo/xcc3/sr680a",
      "model": "ThinkSystem SR680a V3",
      "biosVersion": "R3E106I",
      "bmcVersion": "R3X308M 3.10 2024-11-21",
      "redfishVersion": "1.16.0",
      "captureDate": "unknown",
      "bytesBefore": 7715356,
      "bytesAfter": 79027,
      "documentsBefore": 1150,
      "documentsAfter": 10,
      "prunedRegistryEntries": 192,
      "discovery": {
        "registry": 20,
        "displayNameToAttr": 0
      }
    }
  },
  {
    "name": "xcc2/thinksystem-sr780a-v3__bios-r3e108c__bmc-r3x314r-5.10",
    "sha256": "7b345fc1c5ee99ef9e23a617fc0f18e7ca67ab2c8eb50df85a586302b161b329",
    "minVectors": {
      "documents": 10
    },
    "provenance": {
      "sample": "lenovo/xcc3/sr780a",
      "model": "ThinkSystem SR780a V3",
      "biosVersion": "R3E108C",
      "bmcVersion": "R3X314R 5.10 2025-05-08",
      "redfishVersion": "1.20.0",
      "captureDate": "unknown",
      "bytesBefore": 6869728,
      "bytesAfter": 119295,
      "documentsBefore": 1231,
      "documentsAfter": 10,
      "prunedRegistryEntries": 398,
      "discovery": {
        "registry": 20,
        "displayNameToAttr": 0
      }
    }
  }
];
