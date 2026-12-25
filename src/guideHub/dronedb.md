---
id: dronedb
title: Photos from DroneDB
summary: Process the photos of a DroneDB dataset on this computer - the start from the Hub, the session, and what is kept where.
category: Start here
order: 1
---
Select photos or a folder in DroneDB and choose **Process on this computer**. WebSfM
opens in a new tab, makes a project, and copies the photos from the dataset into it. The
photos, the work and the results stay on this computer until you save or publish them.

## Getting the photos
A large set asks first whether to keep the project in a folder on your disk. That is the
safer place: a browser may delete its own storage when the disk is full. The download
shows how far it is. **Pause** stops it; what has arrived stays, and **Continue download**
or a reload of the page gets the rest. A file that fails is listed with **Retry**.

A ground control list (`gcp_list.txt`) in the selection is read after the photos, and the
import dialog asks how accurate the points are. A mark whose photo name fits several
photos waits under **Control & Markers** in the sidebar until you choose the photo.

## The coordinate system
A georeferenced DEM or orthophoto needs a projected coordinate system. When all photos are
there, WebSfM chooses one and names it above the ribbon: the system of the ground control
list when that is a projected one, otherwise the UTM zone (near the poles, the polar
system) of the middle of the photos. Without a list and without GPS in the photos nothing
is chosen. Choose another one under **Other ▸ Project Settings** at any time; WebSfM does
not choose again after that.

## Signing in
The page uses your DroneDB sign-in and renews it while the tab is open. When it ends,
requests wait: sign in in another tab and press **Continue**. When you sign out, the
project waits behind a sign-in screen and comes back when you sign in again. Each user of
this browser sees only their own projects. The files are not encrypted, so on a shared
computer delete the local copy when you are done.

## Your local projects
The project list shows the dataset of each project and whether its work is saved there.
Closing the tab asks first while it is not. Deleting a project removes the copy on this
computer only; the dataset keeps its files.
